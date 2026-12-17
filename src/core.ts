import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import {
  contentText,
  type AssistantMessage,
  type Message,
  type Model,
  type ProviderHeaders,
  type ProviderStreamOptions,
  type Usage,
  uuidv7,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  estimateTokens,
  sessionEntryToContextMessages,
  type ExtensionContext,
  type SessionBeforeCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

import type { OneRoundCompactionConfig, ThinkingLevel } from "./config.js";
import { DECISION_RECONCILIATION_PROMPT, SPLIT_TURN_NOTE } from "./prompts.js";
import { renderLiveSubagentRoster, type LiveSubagentRoster } from "./subagent-roster.js";
import { renderRunningBackgroundCommands, type RunningBackgroundRoster } from "./background-roster.js";
import { renderDurableUserReferences, type DurableUserReference, type UserArtifactLocator, type UserArtifactRecord } from "./user-artifacts.js";

const execFileAsync = promisify(execFile);

export type LaneName = "audit" | "execution";

export interface LaneResolvedConfig {
  model: string;
  thinkingLevel: ThinkingLevel;
}

export interface LaneResult {
  lane: LaneName;
  text: string;
  usage: Usage;
  model: string;
  thinkingLevel: ThinkingLevel;
  durationMs: number;
}

export interface GitState {
  root: string;
  branch: string;
  head: string;
  dirty: string[];
  truncated: boolean;
}

export interface UserMessageLedgerEntry {
  /** Optional for checkpoints written before message locators were retained. */
  entryId?: string;
  sourceSessionId?: string;
  timestamp: number;
  text: string;
  originalChars: number;
  trimmed: boolean;
}

export interface DeterministicRenderBudgets {
  gitStateChars: number;
  editedFilesChars: number;
  readFilesChars: number;
  userMessagesChars: number;
  userArtifactReferencesChars: number;
  /** A current, bounded direct-agent roster. Included in checkpoint token fitting. */
  subagentRosterChars?: number;
  /** Preserve currently running background shell tasks in the token budget. */
  backgroundRosterChars?: number;
}

export interface DeterministicState {
  splitReply?: string;
  git?: GitState;
  /** Fresh in-process snapshot, not a stale previous checkpoint or transcript copy. */
  subagentRoster?: LiveSubagentRoster;
  /** Snapshot of jobs that can outlive the compaction turn. */
  backgroundRoster?: RunningBackgroundRoster;
  /** Cumulative Pi-compatible file metadata retained in details for recovery/diagnostics. */
  readFiles: string[];
  modifiedFiles: string[];
  /** Trace-local paths ordered newest touch first; these are what the checkpoint renders. */
  traceReadFiles: string[];
  traceEditedFiles: string[];
  /** Latest 20 compacted HUMAN user messages, excluding the retained raw suffix. */
  userMessages: UserMessageLedgerEntry[];
  /** LLM-selected references to exact oversized human messages kept out-of-context. */
  durableUserReferences?: DurableUserReference[];
  /** Runtime manifest metadata; only IDs/references are persisted in compaction details. */
  userArtifacts?: UserArtifactRecord[];
  /** Provenance-qualified catalog identity retained across forked child sessions. */
  knownUserArtifacts?: UserArtifactLocator[];
  /** Legacy/display IDs retained for backward compatibility and diagnostics. */
  knownUserArtifactIds?: string[];
}

export interface OneRoundDetails {
  plugin: "pi-one-round-compaction";
  version: 6;
  lanes: Array<{
    lane: LaneName;
    model: string;
    thinkingLevel: ThinkingLevel;
    durationMs: number;
    usage: Usage;
  }>;
  wallTimeMs: number;
  keepRecentTokens: number;
  boundaryMode: "whole-turn" | "split-turn" | "pi-fallback";
  retainedTurns: number;
  estimatedRetainedTokens: number;
  targetPostCompactTokens: number;
  effectiveRecentTokenBudget: number;
  estimatedTokensAfter: number;
  targetExceeded: boolean;
  /** Full estimated request, not just conversation content. */
  systemTokens?: number;
  providerOverheadTokens?: number;
  laneOutputBudgetTokens?: number;
  minimumEstimatedTokensAfter?: number;
  isSplitTurn: boolean;
  readFiles: string[];
  modifiedFiles: string[];
  traceReadFiles: string[];
  traceEditedFiles: string[];
  userMessages: UserMessageLedgerEntry[];
  knownUserArtifactIds: string[];
  knownUserArtifacts: UserArtifactLocator[];
  durableUserReferences: DurableUserReference[];
  renderBudgets: DeterministicRenderBudgets;
  git?: GitState;
}

type CompactionMessage = Parameters<typeof convertToLlm>[0][number];

export interface WholeTurnPreparation {
  messagesToSummarize: CompactionMessage[];
  firstKeptEntryId: string;
  previousSummary: string | undefined;
  retainedTurns: number;
  estimatedRetainedTokens: number;
  boundaryMode: "whole-turn" | "split-turn" | "pi-fallback";
  isSplitTurn: boolean;
}

type PromptBuildInput = {
  lane: LaneName;
  lanePrompt: string;
  serializedConversation: string;
  previousSummary: string | undefined;
  customInstructions: string | undefined;
  deterministic: DeterministicState;
  renderBudgets: DeterministicRenderBudgets;
  isSplitTurn: boolean;
  userArtifactCandidates?: string;
  targetOutputTokens?: number;
};

function clip(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[… ${text.length - maxChars} chars omitted]`;
}

function clipEvidence(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const marker = `\n[… ${text.length - maxChars} chars omitted from middle …]\n`;
  const head = Math.ceil(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head);
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ""}`;
}

function serializeToolCallArguments(value: unknown, maxChars = 3000): string {
  try {
    return clipEvidence(JSON.stringify(value), maxChars);
  } catch {
    return "[unserializable arguments]";
  }
}

function convertedMessageText(message: CompactionMessage): string {
  const converted = convertToLlm([message])[0];
  return converted ? contentText(converted.content, "").trim() : "";
}

function toolEvidenceBudget(toolName: string, baseChars: number): number {
  const name = toolName.toLowerCase();
  if (name.startsWith("codegraph") || name === "module_report" || name === "semble_search" || name === "read_symbol" || name === "session_search" || name === "memory_search") {
    return Math.max(baseChars, Math.min(6000, baseChars * 3));
  }
  return baseChars;
}

function compactToolResultLocator(message: Extract<CompactionMessage, { role: "toolResult" }>): string | undefined {
  if (message.toolName !== "user_artifact" || !isObject(message.details)) return undefined;
  const action = typeof message.details.action === "string" ? message.details.action : undefined;
  const id = typeof message.details.id === "string" ? message.details.id : undefined;
  const sourceSessionId = typeof message.details.sourceSessionId === "string" ? message.details.sourceSessionId : undefined;
  if (!action || !id) return undefined;
  const range = typeof message.details.startChar === "number" && typeof message.details.endChar === "number"
    ? ` chars=${message.details.startChar}-${message.details.endChar}`
    : "";
  const total = typeof message.details.totalChars === "number" ? ` totalChars=${message.details.totalChars}` : "";
  return `action=${action} id=${id}${sourceSessionId ? ` sourceSessionId=${sourceSessionId}` : ""}${range}${total}; exact source remains recoverable with user_artifact`;
}

/**
 * Execution-oriented view. Native user messages remain authoritative. Generated
 * extension/custom/bash/summary messages are evidence, never mislabeled as human,
 * and are bounded like tool results so background workflow payloads cannot dominate
 * the compaction request.
 */
export function serializeExecutionView(
  messages: Parameters<typeof convertToLlm>[0],
  toolResultChars: number,
  thinkingChars: number,
): string {
  const parts: string[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      const text = contentText(message.content, "").trim();
      if (text) parts.push(`[User]: ${text}`);
      continue;
    }

    if (message.role === "assistant") {
      const assistantParts: string[] = [];
      const text = contentText(message.content, "").trim();
      if (text) assistantParts.push(`[Assistant]: ${text}`);

      if (thinkingChars > 0) {
        const thinking = message.content
          .filter((part) => part.type === "thinking")
          .map((part) => part.thinking)
          .join("\n")
          .trim();
        if (thinking) assistantParts.push(`[Assistant thinking]: ${clip(thinking, thinkingChars)}`);
      }

      const toolCalls = message.content
        .filter((part) => part.type === "toolCall")
        .map((part) => `${part.name}(${serializeToolCallArguments(part.arguments)})`);
      if (toolCalls.length > 0) assistantParts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);

      if (assistantParts.length > 0) parts.push(assistantParts.join("\n"));
      continue;
    }

    if (message.role === "toolResult") {
      const text = contentText(message.content, "").trim();
      const label = `[Tool result: ${message.toolName}${message.isError ? " ERROR" : ""}]`;
      const locator = compactToolResultLocator(message);
      if (locator) {
        parts.push(`${label} ${locator}`);
      } else if (text) {
        parts.push(`${label} ${clipEvidence(text, toolEvidenceBudget(message.toolName, toolResultChars))}`);
      }
      continue;
    }

    if (message.role === "custom") {
      const text = convertedMessageText(message);
      if (text) {
        // pi-subagents emits cumulative transcript snapshots through the subagent
        // tool, but its final workflow/child handoff arrives as subagent-notify.
        // Spend the larger budget on that compact semantic handoff, not on every
        // overlapping transcript poll.
        const budget = message.customType === "subagent-notify"
          ? Math.max(toolResultChars, Math.min(12_000, toolResultChars * 6))
          : toolResultChars;
        parts.push(`[Extension message${message.customType ? `: ${message.customType}` : ""}]: ${clipEvidence(text, budget)}`);
      }
      continue;
    }

    if (message.role === "bashExecution") {
      const text = convertedMessageText(message);
      if (text) parts.push(`[Bash execution]: ${clipEvidence(text, toolResultChars)}`);
      continue;
    }

    if (message.role === "branchSummary" || message.role === "compactionSummary") {
      const text = convertedMessageText(message);
      if (text) parts.push(`[Prior summary evidence]: ${clipEvidence(text, Math.max(toolResultChars, 3500))}`);
    }
  }

  return parts.join("\n\n");
}

export function extractRecentUserContext(
  messages: Parameters<typeof convertToLlm>[0],
  maxChars: number,
): string[] {
  if (maxChars <= 0) return [];
  const users = convertToLlm(messages)
    .filter((message): message is Extract<Message, { role: "user" }> => message.role === "user")
    .map((message) => contentText(message.content, "").trim())
    .filter(Boolean);

  const selected: string[] = [];
  let used = 0;
  for (let i = users.length - 1; i >= 0; i--) {
    const text = users[i]!;
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    if (text.length <= remaining) {
      selected.push(text);
      used += text.length;
      continue;
    }
    selected.push(`${text.slice(0, remaining)}\n[… user message truncated]`);
    break;
  }
  return selected.reverse();
}

function stripUserTrimMarker(text: string): string {
  return text.replace(/\n\[TRIMMED: original [^\]]+ chars\]$/, "");
}

function capUserMessage(
  text: string,
  maxChars: number,
  knownOriginalChars: number = text.length,
): Pick<UserMessageLedgerEntry, "text" | "originalChars" | "trimmed"> {
  const source = stripUserTrimMarker(text);
  const originalChars = Math.max(knownOriginalChars, source.length);
  if (originalChars <= maxChars && source.length <= maxChars) {
    return { text: source, originalChars, trimmed: false };
  }
  const marker = `\n[TRIMMED: original ${originalChars.toLocaleString()} chars]`;
  const room = Math.max(0, maxChars - marker.length);
  const tail = Math.floor(room / 3);
  const preview = source.length > room && tail > 0
    ? source.slice(0, room - tail - 1) + "…" + source.slice(-tail)
    : source.slice(0, room);
  return {
    text: `${preview}${marker}`,
    originalChars,
    trimmed: true,
  };
}

/** Only user-visible text since the latest request in this interrupted turn. */
export function lastSplitReply(messages: readonly CompactionMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" || m.role === "compactionSummary") break;
    if (m.role !== "assistant") continue;
    const text = m.content.filter(block => block.type === "text").map(block => block.text).join(" ").trim();
    if (text) return text.length > 1200 ? text.slice(0, 800) + "…" + text.slice(-399) : text;
  }
  return undefined;
}

const MAX_USER_LEDGER_MESSAGES = 20;

/**
 * Keep the latest compacted human messages, stopping before the retained raw
 * suffix. Older messages remain in session history and the summarized state.
 * Bound the ledger by message count and each message by characters.
 */
export function collectUserMessageLedger(
  branchEntries: SessionEntry[],
  firstKeptEntryId: string,
  perMessageChars: number,
  sourceSessionId?: string,
): UserMessageLedgerEntry[] {
  const firstKeptIndex = branchEntries.findIndex((entry) => entry.id === firstKeptEntryId);
  const end = firstKeptIndex >= 0 ? firstKeptIndex : branchEntries.length;
  const ledger: UserMessageLedgerEntry[] = [];
  const seen = new Set<string>();
  const originalSessions = new Map<string, string>();

  const add = (entry: UserMessageLedgerEntry): void => {
    const identityPrefix = stripUserTrimMarker(entry.text).slice(0, 160);
    const key = `${entry.timestamp}\u0000${entry.originalChars}\u0000${identityPrefix}`;
    if (seen.has(key)) return;
    seen.add(key);
    ledger.push(entry);
  };

  // Prefer exact persisted human messages when Pi still exposes the raw branch.
  // This also lets a later increase of userMessageChars recover a richer preview
  // instead of being permanently limited by an older checkpoint's smaller cap.
  for (let i = 0; i < end; i++) {
    const entry = branchEntries[i]!;
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const fallbackTimestamp = Date.parse(entry.timestamp) || 0;
    const text = contentText(entry.message.content, "").trim();
    if (!text) continue;
    const capped = capUserMessage(text, perMessageChars);
    add({
      entryId: entry.id,
      ...(sourceSessionId ? { sourceSessionId } : {}),
      timestamp: typeof entry.message.timestamp === "number" ? entry.message.timestamp : fallbackTimestamp,
      ...capped,
    });
  }

  // v4+ details are a fallback for a future Pi that no longer exposes older raw
  // entries. Never consume v3 details: v3 accidentally admitted custom/subagent
  // notifications after convertToLlm() mapped them to role=user.
  for (let i = 0; i < end; i++) {
    const entry = branchEntries[i]!;
    if (entry.type !== "compaction" || !isObject(entry.details)) continue;
    if (entry.details.plugin !== "pi-one-round-compaction" || (entry.details.version !== 4 && entry.details.version !== 5 && entry.details.version !== 6)) continue;
    const prior = entry.details.userMessages;
    if (!Array.isArray(prior)) continue;
    for (const value of prior) {
      if (!isObject(value)) continue;
      if (typeof value.text !== "string" || typeof value.originalChars !== "number") continue;
      const timestamp = typeof value.timestamp === "number" ? value.timestamp : Date.parse(entry.timestamp) || 0;
      // Fork copies keep their entry IDs, but the history index uses the first session.
      if (typeof value.entryId === "string" && typeof value.sourceSessionId === "string" &&
          !originalSessions.has(`${value.entryId}:${timestamp}`)) originalSessions.set(`${value.entryId}:${timestamp}`, value.sourceSessionId);
      const capped = capUserMessage(value.text, perMessageChars, value.originalChars);
      add({
        ...(typeof value.entryId === "string" ? { entryId: value.entryId } : {}),
        ...(typeof value.sourceSessionId === "string" ? { sourceSessionId: value.sourceSessionId } : {}),
        timestamp,
        ...capped,
        trimmed: value.trimmed === true || capped.trimmed,
      });
    }
  }

  for (const entry of ledger) {
    const origin = entry.entryId && originalSessions.get(`${entry.entryId}:${entry.timestamp}`);
    if (origin) entry.sourceSessionId = origin;
  }
  return ledger.sort((a, b) => a.timestamp - b.timestamp).slice(-MAX_USER_LEDGER_MESSAGES);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isTurnStartMessage(message: CompactionMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "assistant":
    case "toolResult":
      return false;
  }
  return false;
}

function entryMessagesForCompaction(entry: SessionEntry): CompactionMessage[] {
  if (entry.type === "compaction") return [];
  return (sessionEntryToContextMessages(entry) as CompactionMessage[]).filter(message => (message.role as string) !== "system");
}

function estimateEntryRangeTokens(entries: SessionEntry[], start: number, end: number): number {
  let tokens = 0;
  for (let i = start; i < end; i++) {
    for (const message of entryMessagesForCompaction(entries[i]!)) tokens += estimateTokens(message);
  }
  return tokens;
}

function collectEntryRangeMessages(entries: SessionEntry[], start: number, end: number): CompactionMessage[] {
  const messages: CompactionMessage[] = [];
  for (let i = start; i < end; i++) messages.push(...entryMessagesForCompaction(entries[i]!));
  return messages;
}

function previousCompactionBoundary(entries: SessionEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "compaction") continue;
    const firstKeptIndex = entries.findIndex((candidate) => candidate.id === entry.firstKeptEntryId);
    return firstKeptIndex >= 0 ? firstKeptIndex : i + 1;
  }
  return 0;
}

const DEFAULT_CHECKPOINT_OVERHEAD_RESERVE_TOKENS = 1_000;

/**
 * Reserve room for bounded deterministic state and checkpoint structure, then
 * spend the remainder on raw recent context. Account for the fixed system/tool
 * loadout and reserve space for both summaries before choosing the cut.
 */
export function computeEffectiveRecentTokenBudget(params: {
  targetPostCompactTokens: number;
  keepRecentTokens: number;
  deterministicReserveChars: number;
  overheadReserveTokens?: number;
  minimumRecentTokens?: number;
  fixedContextTokens?: number;
  summaryReserveTokens?: number;
}): number {
  const keep = Math.max(0, params.keepRecentTokens);
  if (keep === 0) return 0;
  const overhead = params.overheadReserveTokens ?? DEFAULT_CHECKPOINT_OVERHEAD_RESERVE_TOKENS;
  const minimum = Math.min(keep, params.minimumRecentTokens ?? 0);
  const deterministicTokens = Math.ceil(Math.max(0, params.deterministicReserveChars) / 4);
  const available = params.targetPostCompactTokens - (params.fixedContextTokens ?? 0) - (params.summaryReserveTokens ?? 0) - deterministicTokens - overhead;
  return Math.min(keep, Math.max(minimum, available));
}

function isCutPointMessage(message: CompactionMessage): boolean {
  switch (message.role) {
    case "user":
    case "assistant":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    case "toolResult":
      return false;
  }
  return false;
}

function isTurnStartEntry(entry: SessionEntry): boolean {
  return entryMessagesForCompaction(entry).some(isTurnStartMessage);
}

function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (isTurnStartEntry(entries[i]!)) return i;
  }
  return -1;
}

/**
 * Pi's public preparation is based on its configured keepRecentTokens. When our
 * post-compaction target needs a smaller raw suffix, reproduce the same safe
 * message-boundary rule with the effective budget. Tool results are never orphaned
 * from their preceding assistant tool call.
 */
function prepareBudgetedSplit(
  entries: SessionEntry[],
  boundaryStart: number,
  recentTokenBudget: number,
  previousSummary: string | undefined,
): WholeTurnPreparation | undefined {
  const cutPoints: number[] = [];
  for (let i = boundaryStart; i < entries.length; i++) {
    if (entryMessagesForCompaction(entries[i]!).some(isCutPointMessage)) cutPoints.push(i);
  }
  if (cutPoints.length === 0) return undefined;

  let thresholdIndex = boundaryStart;
  let accumulated = 0;
  const target = Math.max(1, recentTokenBudget);
  for (let i = entries.length - 1; i >= boundaryStart; i--) {
    accumulated += estimateEntryRangeTokens(entries, i, i + 1);
    if (accumulated >= target) {
      thresholdIndex = i;
      break;
    }
  }

  let cutIndex = cutPoints[cutPoints.length - 1]!;
  for (const candidate of cutPoints) {
    if (candidate >= thresholdIndex) {
      cutIndex = candidate;
      break;
    }
  }

  const startsTurn = isTurnStartEntry(entries[cutIndex]!);
  const turnStartIndex = startsTurn ? -1 : findTurnStartIndex(entries, cutIndex, boundaryStart);
  const isSplitTurn = !startsTurn && turnStartIndex >= boundaryStart;
  const historyEnd = isSplitTurn ? turnStartIndex : cutIndex;
  const messagesToSummarize = collectEntryRangeMessages(entries, boundaryStart, historyEnd);
  if (isSplitTurn) {
    messagesToSummarize.push(...collectEntryRangeMessages(entries, turnStartIndex, cutIndex));
  }
  if (messagesToSummarize.length === 0) return undefined;

  const firstKept = entries[cutIndex];
  if (!firstKept?.id) return undefined;
  const retainedTokens = estimateEntryRangeTokens(entries, cutIndex, entries.length);
  let retainedTurns = 0;
  for (let i = cutIndex; i < entries.length; i++) {
    if (isTurnStartEntry(entries[i]!)) retainedTurns++;
  }

  return {
    messagesToSummarize,
    firstKeptEntryId: firstKept.id,
    previousSummary,
    retainedTurns,
    estimatedRetainedTokens: retainedTokens,
    boundaryMode: isSplitTurn ? "split-turn" : "whole-turn",
    isSplitTurn,
  };
}

/**
 * Keep the newest complete turns whose estimated total fits recentTokenBudget.
 * If the newest turn alone exceeds that budget, split the turn at a provider-safe
 * message boundary rather than retaining a 100k+ tool-heavy turn verbatim.
 */
export function prepareWholeTurnCompaction(
  event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">,
  recentTokenBudget: number = event.preparation.settings.keepRecentTokens,
): WholeTurnPreparation {
  const entries = event.branchEntries;
  const boundaryStart = previousCompactionBoundary(entries);
  const turnStarts: number[] = [];

  for (let i = boundaryStart; i < entries.length; i++) {
    if (isTurnStartEntry(entries[i]!)) turnStarts.push(i);
  }

  if (turnStarts.length > 0) {
    let selectedTurn = turnStarts.length - 1;
    let retainedTokens = estimateEntryRangeTokens(entries, turnStarts[selectedTurn]!, entries.length);

    if (retainedTokens <= recentTokenBudget) {
      for (let turn = selectedTurn - 1; turn >= 0; turn--) {
        const startIndex = turnStarts[turn]!;
        const endIndex = turnStarts[turn + 1]!;
        const turnTokens = estimateEntryRangeTokens(entries, startIndex, endIndex);
        if (retainedTokens + turnTokens > recentTokenBudget) break;
        retainedTokens += turnTokens;
        selectedTurn = turn;
      }

      const firstKeptIndex = turnStarts[selectedTurn]!;
      const messagesToSummarize = collectEntryRangeMessages(entries, boundaryStart, firstKeptIndex);
      const firstKept = entries[firstKeptIndex];
      if (messagesToSummarize.length > 0 && firstKept?.id) {
        return {
          messagesToSummarize,
          firstKeptEntryId: firstKept.id,
          previousSummary: event.preparation.previousSummary,
          retainedTurns: turnStarts.length - selectedTurn,
          estimatedRetainedTokens: retainedTokens,
          boundaryMode: "whole-turn",
          isSplitTurn: false,
        };
      }
    } else {
      const split = prepareBudgetedSplit(
        entries,
        boundaryStart,
        recentTokenBudget,
        event.preparation.previousSummary,
      );
      if (split) return split;
    }
  }

  // Last-resort compatibility path for unusual entry shapes that our public
  // boundary scan cannot classify. Pi already prepared a valid provider-safe cut.
  const fallbackMessages = [
    ...event.preparation.messagesToSummarize,
    ...event.preparation.turnPrefixMessages,
  ];
  const fallbackFirstIndex = entries.findIndex((entry) => entry.id === event.preparation.firstKeptEntryId);
  const retainedTokens = fallbackFirstIndex >= 0
    ? estimateEntryRangeTokens(entries, fallbackFirstIndex, entries.length)
    : event.preparation.settings.keepRecentTokens;
  const retainedTurns = fallbackFirstIndex >= 0
    ? turnStarts.filter((turnStart) => turnStart >= fallbackFirstIndex).length
    : 0;

  return {
    messagesToSummarize: fallbackMessages,
    firstKeptEntryId: event.preparation.firstKeptEntryId,
    previousSummary: event.preparation.previousSummary,
    retainedTurns,
    estimatedRetainedTokens: retainedTokens,
    boundaryMode: "pi-fallback",
    isSplitTurn: event.preparation.isSplitTurn,
  };
}

function classifyFileTool(name: string): "read" | "edit" | undefined {
  const normalized = name.toLowerCase();
  if (normalized === "edit" || normalized === "write" || normalized.endsWith("_edit") || normalized.endsWith("_write")) {
    return "edit";
  }
  if (normalized === "read" || normalized.endsWith("_read")) return "read";
  return undefined;
}

export function collectFileState(
  event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">,
  actualDiscardedMessages: CompactionMessage[] = [],
): {
  readFiles: string[];
  modifiedFiles: string[];
  traceReadFiles: string[];
  traceEditedFiles: string[];
} {
  const read = new Set(event.preparation.fileOps.read);
  const modified = new Set([
    ...event.preparation.fileOps.written,
    ...event.preparation.fileOps.edited,
  ]);
  const traceRead = new Map<string, number>();
  const traceEdited = new Map<string, number>();
  let ordinal = 0;

  // Scan exactly the messages this compaction discards. The last observed touch
  // wins so rendered file state is ordered by recency rather than alphabetically.
  for (const message of convertToLlm(actualDiscardedMessages)) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "toolCall" || !isObject(part.arguments)) continue;
      const filePath = typeof part.arguments.path === "string" ? part.arguments.path : undefined;
      if (!filePath) continue;
      const effect = classifyFileTool(part.name);
      if (effect === "read") {
        read.add(filePath);
        traceRead.set(filePath, ordinal++);
      }
      if (effect === "edit") {
        modified.add(filePath);
        traceEdited.set(filePath, ordinal++);
      }
    }
  }

  // Keep Pi-compatible cumulative metadata in details for later recovery, but do
  // not render it as if every historical file was edited in this trace.
  for (let i = event.branchEntries.length - 1; i >= 0; i--) {
    const entry = event.branchEntries[i]!;
    if (entry.type !== "compaction") continue;
    if (isObject(entry.details)) {
      for (const file of strings(entry.details.readFiles)) read.add(file);
      for (const file of strings(entry.details.modifiedFiles)) modified.add(file);
    }
    break;
  }

  for (const file of modified) read.delete(file);
  for (const file of traceEdited.keys()) traceRead.delete(file);
  const newestFirst = (map: Map<string, number>) => [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([file]) => file);

  return {
    readFiles: [...read].sort(),
    modifiedFiles: [...modified].sort(),
    traceReadFiles: newestFirst(traceRead),
    traceEditedFiles: newestFirst(traceEdited),
  };
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: 2500,
    maxBuffer: 1024 * 1024,
    encoding: "utf8",
  });
  return stdout.trim();
}

function dirtyLinePath(line: string): string | undefined {
  const raw = line.length > 3 ? line.slice(3).trim() : "";
  if (!raw) return undefined;
  const destination = raw.includes(" -> ") ? raw.slice(raw.lastIndexOf(" -> ") + 4) : raw;
  // Quoted porcelain paths can contain C-style escapes. Leave those in stable Git
  // order rather than pretending we can map them reliably to an fs timestamp.
  if (destination.startsWith('"') && destination.endsWith('"')) return undefined;
  return destination;
}

export async function collectGitState(cwd: string): Promise<GitState | undefined> {
  try {
    const root = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
    const [branch, head, statusText] = await Promise.all([
      runGit(root, ["branch", "--show-current"]),
      runGit(root, ["rev-parse", "--short=12", "HEAD"]),
      runGit(root, ["status", "--porcelain=v1", "--untracked-files=normal"]),
    ]);
    const allDirty = statusText ? statusText.split("\n").filter(Boolean) : [];
    const ranked = await Promise.all(allDirty.map(async (line, index) => {
      const relative = dirtyLinePath(line);
      if (!relative) return { line, mtimeMs: 0, index };
      try {
        const info = await stat(path.join(root, relative));
        return { line, mtimeMs: info.mtimeMs, index };
      } catch {
        // Deleted/renamed-away paths have no current mtime. Keep their Git order
        // after paths for which a current modification time exists.
        return { line, mtimeMs: 0, index };
      }
    }));
    ranked.sort((a, b) => b.mtimeMs - a.mtimeMs || b.index - a.index);
    const dirty = ranked.slice(0, 200).map((item) => item.line);
    return {
      root,
      branch: branch || "(detached)",
      head,
      dirty,
      truncated: allDirty.length > dirty.length,
    };
  } catch {
    return undefined;
  }
}

function clipAtLineBoundary(text: string, maxChars: number, marker: string): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const room = Math.max(0, maxChars - marker.length - 1);
  const prefix = text.slice(0, room);
  const boundary = prefix.lastIndexOf("\n");
  const kept = boundary > Math.floor(room * 0.55) ? prefix.slice(0, boundary) : prefix;
  return `${kept}\n${marker}`;
}

function renderPathList(title: string, paths: string[], maxChars: number): string {
  if (maxChars <= 0 || paths.length === 0) return "";
  const lines = [`### ${title}`];
  let used = lines[0]!.length;
  let included = 0;
  for (const file of paths) {
    const line = `- ${file}`;
    if (used + 1 + line.length > maxChars) break;
    lines.push(line);
    used += 1 + line.length;
    included++;
  }
  if (included < paths.length) {
    const marker = `[… ${paths.length - included} older path(s) omitted; full list retained in compaction details]`;
    if (used + 1 + marker.length <= maxChars) lines.push(marker);
  }
  return lines.join("\n");
}

function renderGitState(git: GitState, maxChars: number): string {
  if (maxChars <= 0) return "";
  const lines = [
    "### Git state",
    "```text",
    `root: ${git.root}`,
    `branch: ${git.branch}`,
    `HEAD: ${git.head}`,
    "working tree (most recently modified first when mtime is available):",
    ...(git.dirty.length > 0 ? git.dirty : ["(clean)"]),
    ...(git.truncated ? ["[… additional dirty paths omitted]"] : []),
    "```",
  ];
  return clipAtLineBoundary(
    lines.join("\n"),
    maxChars,
    "[… git state clipped; full structured state retained in compaction details]",
  );
}

function renderUserMessageBody(entry: UserMessageLedgerEntry, bodyChars: number): string {
  if (bodyChars <= 0) return "";
  const compact = stripUserTrimMarker(entry.text).replace(/\s*\n\s*/g, " ↵ ") + (entry.trimmed ? "…" : "");
  if (compact.length <= bodyChars) return compact;
  // Corrections and the actual question often follow a pasted log.
  const tail = Math.floor((bodyChars - 1) / 3);
  return compact.slice(0, bodyChars - 1 - tail) + "…" + (tail ? compact.slice(-tail) : "");
}

export function renderUserMessageLedger(entries: UserMessageLedgerEntry[], maxChars: number): string {
  if (maxChars <= 0 || entries.length === 0) return "";
  // Keep the 20-entry structured record for compatibility. Bound the preview even for legacy records.
  entries = entries.slice(-MAX_USER_LEDGER_MESSAGES);
  const sessions = [...new Set(entries.flatMap(e => e.sourceSessionId ? [e.sourceSessionId] : []))];
  const heading = [
    "### Recent compacted user-message ledger (history only, oldest first)",
    "Older or shortened messages: session_history action=read with session_id (expand S#) and entry_id. If missing, search by phrase.",
    ...sessions.map((id, i) => `S${i + 1}=${id}`),
  ].join("\n");
  if (heading.length >= maxChars) return "Older requests in session history.".slice(0, maxChars);
  const prefixes = entries.map(e => {
    const source = e.sourceSessionId ? `S${sessions.indexOf(e.sourceSessionId) + 1}` : "";
    const key = [source, e.entryId].filter(Boolean).join("/");
    return key ? `[${key}] ` : "- ";
  });
  const structural = heading.length + prefixes.reduce((sum, prefix) => sum + prefix.length + 1, 0);
  if (structural >= maxChars) {
    return clipAtLineBoundary(
      `${heading}\n[${entries.length} message records retained in compaction details]`,
      maxChars,
      "[… user ledger metadata clipped]",
    );
  }

  const availableBodies = maxChars - structural;
  // First give every genuine user message a useful minimum, then distribute the
  // rest from newest to oldest toward each message's configured per-message cap.
  // Short messages stay intact instead of being forced to the same width as giant pasted plans.
  const minimum = Math.min(260, Math.max(1, Math.floor(availableBodies / entries.length)));
  const allocations = entries.map((entry) => Math.min(minimum, entry.text.length));
  let remaining = availableBodies - allocations.reduce((sum, value) => sum + value, 0);
  while (remaining > 0) {
    let changed = false;
    for (let i = entries.length - 1; i >= 0 && remaining > 0; i--) {
      const wanted = entries[i]!.text.length;
      if (allocations[i]! >= wanted) continue;
      const add = Math.min(64, wanted - allocations[i]!, remaining);
      allocations[i] = allocations[i]! + add;
      remaining -= add;
      changed = true;
    }
    if (!changed) break;
  }
  const lines = entries.map((entry, index) => `${prefixes[index]}${renderUserMessageBody(entry, allocations[index]!)}`);
  return [heading, ...lines].join("\n");
}

function renderDeterministicState(
  state: DeterministicState,
  budgets: DeterministicRenderBudgets,
): string {
  const sections: string[] = [];
  const roster = renderLiveSubagentRoster(state.subagentRoster, budgets.subagentRosterChars ?? 0);
  if (roster) sections.push(roster);
  const activeJobs = renderRunningBackgroundCommands(state.backgroundRoster, budgets.backgroundRosterChars ?? 0);
  if (activeJobs) sections.push(activeJobs);
  if (state.git) {
    const git = renderGitState(state.git, budgets.gitStateChars);
    if (git) sections.push(git);
  }
  const edited = renderPathList(
    "Files edited/written in this compacted trace (most recent first)",
    state.traceEditedFiles,
    budgets.editedFilesChars,
  );
  if (edited) sections.push(edited);
  const read = renderPathList(
    "Files read in this compacted trace (most recent first)",
    state.traceReadFiles,
    budgets.readFilesChars,
  );
  if (read) sections.push(read);
  const users = renderUserMessageLedger(state.userMessages, budgets.userMessagesChars);
  if (users) sections.push(users);
  if (state.splitReply) sections.push("### Last assistant text before the cut (already said, not user approval)\n" +
    state.splitReply.split("\n").map(line => "> " + line).join("\n"));
  const durableSources = renderDurableUserReferences({
    references: state.durableUserReferences ?? [],
    artifacts: state.userArtifacts ?? [],
    maxChars: budgets.userArtifactReferencesChars,
  });
  if (durableSources) sections.push(durableSources);
  if (budgets.userArtifactReferencesChars > 0 && (state.knownUserArtifactIds?.length ?? state.userArtifacts?.length ?? 0) > 0 && !durableSources) {
    sections.push("### Archived oversized user sources\nExact oversized human messages remain searchable with `user_artifact` even when no source is currently active in the checkpoint.");
  }
  return sections.join("\n\n");
}

/**
 * Carry lane-owned state plus the user decisions needed to reconcile next actions.
 * Older native, cache-aware, and extension summaries remain fallible evidence;
 * an unfamiliar old layout must not silently erase the user's earlier answers.
 */
export function compactPreviousSummaryForPrompt(
  summary: string | undefined,
  lane: LaneName = "execution",
  maxChars = 12_000,
): string | undefined {
  const source = summary?.trim();
  if (!source) return undefined;

  const between = (startMarker: string, endMarkers: string[]): string | undefined => {
    const start = source.indexOf(startMarker);
    if (start < 0) return undefined;
    const bodyStart = start + startMarker.length;
    let end = source.length;
    for (const marker of endMarkers) {
      const index = source.indexOf(marker, bodyStart);
      if (index >= 0) end = Math.min(end, index);
    }
    const body = source.slice(bodyStart, end).trim();
    return body || undefined;
  };

  const h2Body = (heading: string): string | undefined => {
    const marker = `## ${heading}`;
    const start = source.indexOf(marker);
    if (start < 0) return undefined;
    const bodyStart = start + marker.length;
    const rest = source.slice(bodyStart);
    const next = /\n## [^\n]+/.exec(rest);
    const body = rest.slice(0, next?.index ?? rest.length).trim();
    return body || undefined;
  };

  const migrationBlock = (title: string, body: string): string => {
    // Demote legacy H2s so they cannot masquerade as current checkpoint sections
    // if a model echoes the migration evidence.
    const demoted = body.replace(/^## /gm, "#### ");
    return `### ${title}\n${demoted}`;
  };

  // The execution lane must see audit-owned answers after their raw turns leave
  // the recent ledger. Otherwise its stale "ask the user" action can persist.
  const decisionEvidence = lane === "execution" ? [
    "Decisions That Still Matter", "Question Status", "Key Decisions", "Open Questions",
    "User Priorities / Decision State", "Constraints / Exclusions / User Corrections",
    "Constraints & Preferences",
  ].flatMap((heading) => {
    const body = h2Body(heading);
    return body ? [migrationBlock(`Prior ${heading.toLowerCase()}`, body)] : [];
  }).join("\n\n") : "";
  const sharedDecisions = decisionEvidence
    ? clip(decisionEvidence, Math.min(4_000, Math.floor(maxChars / 2)))
    : "";
  const withDecisions = (body: string): string => clip([sharedDecisions, body].filter(Boolean).join("\n\n"), maxChars);

  const startMarker = lane === "audit" ? "## Work-State Audit" : "## Execution State";
  const start = source.indexOf(startMarker);
  if (start < 0) {
    const migrated: string[] = [];
    if (lane === "audit") {
      const v5Task = between("## Task Semantics", ["\n## Execution State"]);
      if (v5Task) migrated.push(migrationBlock("Migrated prior accepted-work and decision evidence", v5Task));

      for (const [heading, label] of [
        ["Goal", "Migrated prior goal evidence"],
        ["Constraints & Preferences", "Migrated prior constraints and preferences"],
        ["Key Decisions", "Migrated prior decisions"],
        ["Question Status", "Migrated prior question status"],
        ["Open Questions", "Migrated prior open questions"],
      ] as const) {
        const body = h2Body(heading);
        if (body) migrated.push(migrationBlock(label, body));
      }

    } else {
      for (const [heading, label] of [
        ["Progress", "Migrated prior progress"],
        ["Next Steps", "Migrated prior next steps"],
        ["Critical Context", "Migrated prior critical context"],
      ] as const) {
        const body = h2Body(heading);
        if (body) migrated.push(migrationBlock(label, body));
      }
    }

    if (migrated.length > 0 || sharedDecisions) {
      return withDecisions(`### Previous checkpoint migration evidence\nThis is fallible historical evidence only. Reconcile it against newer user messages and fresh evidence.\n\n${migrated.join("\n\n")}`);
    }
    // Cache-aware summaries and user templates historically had no fixed layout.
    // Preserve their evidence with an explicit uncertainty label, not as live tasks.
    return clip(migrationBlock("Unstructured legacy checkpoint evidence (fallible)",
      `Reconcile this historical text against later dialogue. Its questions and next steps may already be resolved.\n\n${source}`), maxChars);
  }

  const endMarkers = lane === "audit"
    ? ["\n## Execution State"]
    : ["\n## Deterministic State", "\n## Split-turn Context"];

  let end = source.length;
  for (const marker of endMarkers) {
    const index = source.indexOf(marker, start + startMarker.length);
    if (index >= 0) end = Math.min(end, index);
  }

  const laneSource = source.slice(start + startMarker.length, end).trim();
  const headingMatches = [...laneSource.matchAll(/^## ([^\n]+)\s*$/gm)];
  if (headingMatches.length === 0) return withDecisions(source.slice(start, end).trim());

  const sections = new Map<string, string>();
  for (let i = 0; i < headingMatches.length; i++) {
    const match = headingMatches[i]!;
    const heading = match[1]!.trim();
    const sectionStart = match.index ?? 0;
    const sectionEnd = i + 1 < headingMatches.length ? headingMatches[i + 1]!.index! : laneSource.length;
    sections.set(heading, laneSource.slice(sectionStart, sectionEnd).trim());
  }

  const priorities = lane === "audit"
    ? [
        "Active Obligations",
        "Obligation Status",
        "Contradictions / Unsupported Claims",
        "Decisions That Still Matter",
        "Question Status",
        "Important Unknowns",
        "Do-Not-Repeat Knowledge",
      ]
    : [
        "Continuation Anchor",
        "Remaining / Immediate Next Actions",
        "Verification State",
        "Adjustments / Discoveries",
        "Current Code / Repository State",
        "Done",
      ];

  const prioritized = priorities.flatMap((heading) => {
    const section = sections.get(heading);
    return section ? [section] : [];
  });
  if (prioritized.length === 0) return withDecisions(source.slice(start, end).trim());

  return withDecisions(prioritized.join("\n\n"));
}

export function buildLanePrompt(input: PromptBuildInput): string {
  const sections: string[] = [input.lanePrompt.trim(), DECISION_RECONCILIATION_PROMPT];
  if (input.targetOutputTokens !== undefined) {
    sections.push(`## Output budget\nAim for at most ${input.targetOutputTokens} tokens of visible checkpoint text. Prioritize active obligations, exact identifiers, verification state and the continuation anchor. Remove repetition and stale history. Do not omit essential safety or recovery information merely to meet this soft budget.`);
  }

  if (input.customInstructions?.trim()) {
    sections.push(`## Explicit compaction focus\n${input.customInstructions.trim()}`);
  }

  const previous = compactPreviousSummaryForPrompt(
    input.previousSummary,
    input.lane,
  );
  if (previous) {
    sections.push(
      `## Previous LLM checkpoint state (fallible historical state)\nLane-owned state and prior user decisions are carried here as evidence. Reconcile stale questions and next actions with later answers. Fresh deterministic evidence below overrides older claims.\n\n${previous}`,
    );
  }

  if (input.lane === "audit" && input.userArtifactCandidates?.trim()) {
    sections.push(`## Oversized human user-source candidates\n${input.userArtifactCandidates.trim()}`);
  }

  const deterministic = renderDeterministicState(input.deterministic, input.renderBudgets);
  if (deterministic) {
    sections.push(`## Fresh deterministic repository/user evidence\nThis block is authoritative where it states direct facts. Newer explicit user messages and evidence override older generated state.\n\n${deterministic}`);
  }

  if (input.isSplitTurn) sections.push(`## Boundary note\n${SPLIT_TURN_NOTE}`);
  sections.push(`## Older conversation being compacted\n\n<conversation>\n${input.serializedConversation}\n</conversation>`);
  return sections.join("\n\n");
}

function h2Section(text: string, heading: string): string | undefined {
  const pattern = new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}\\s*$`, "m");
  const match = pattern.exec(text);
  if (!match || match.index === undefined) return undefined;
  const bodyStart = match.index + match[0].length;
  const next = /^## [^\n]+\s*$/m.exec(text.slice(bodyStart));
  const bodyEnd = next?.index !== undefined ? bodyStart + next.index : text.length;
  return text.slice(bodyStart, bodyEnd).trim();
}

export type ContinuationLaneRole = "audit" | "execution";

/**
 * The execution LLM is instructed to emit a compact continuation anchor. Keep the
 * one-round topology robust when a cheap summarizer misses that heading: derive
 * the anchor deterministically from its own remaining/risk section rather than
 * silently publishing a checkpoint with no explicit resume point.
 */
export function protectLaneAnchor(result: LaneResult, role: ContinuationLaneRole): LaneResult {
  // Carry-forward parses H2 sections by name. Accepting duplicate sections can
  // silently replace current state with an echoed historical checkpoint.
  const seenHeadings = new Set<string>();
  for (const match of result.text.matchAll(/^## ([^\r\n]+?)\s*$/gm)) {
    const heading = match[1]?.trim();
    if (!heading) continue;
    if (seenHeadings.has(heading)) throw new Error(`${role} lane returned a duplicate checkpoint section: ${heading}`);
    seenHeadings.add(heading);
  }
  const requiredHeading = role === "execution" ? "Continuation Anchor" : undefined;
  if (!requiredHeading || new RegExp(`^## ${requiredHeading}\\s*$`, "m").test(result.text)) return result;

  const source = h2Section(result.text, "Remaining / Immediate Next Actions");
  // Incidental completion language (including "not complete", quoted output,
  // or a completed subtask) cannot establish the state of this lane.
  const body = source?.trim()
    || "UNKNOWN — the summarizer omitted the required continuation state. Re-check retained recent context, work-state audit, and current user messages before taking a new action.";
  return { ...result, text: `## ${requiredHeading}\n${body}\n\n${result.text.trim()}` };
}

export function parseModelReference(reference: string): { provider: string; modelId: string } | undefined {
  const slash = reference.indexOf("/");
  if (slash <= 0 || slash === reference.length - 1) return undefined;
  const provider = reference.slice(0, slash).trim();
  const modelId = reference.slice(slash + 1).trim();
  return provider && modelId ? { provider, modelId } : undefined;
}

// Extension model calls do not pass through Pi's AgentSession attribution transform.
// OpenCode Go requires the same session routing headers that Pi adds to normal agent requests.
function openCodeSessionHeaders(model: { provider: string; baseUrl: string }, sessionId: string): ProviderHeaders | undefined {
  let usesOpenCodeHost = false;
  try {
    usesOpenCodeHost = new URL(model.baseUrl).hostname === "opencode.ai";
  } catch {
    // Provider id is still sufficient for the built-in OpenCode providers.
  }

  if (model.provider !== "opencode" && model.provider !== "opencode-go" && !usesOpenCodeHost) return undefined;
  return { "x-opencode-session": sessionId, "x-opencode-client": "pi" };
}

function mergeProviderHeaders(
  base: ProviderHeaders | undefined,
  override: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
  if (!base && !override) return undefined;
  const merged: ProviderHeaders = { ...(base ?? {}) };
  for (const [name, value] of Object.entries(override ?? {})) {
    const lowerName = name.toLowerCase();
    for (const existingName of Object.keys(merged)) {
      if (existingName.toLowerCase() === lowerName) delete merged[existingName];
    }
    merged[name] = value;
  }
  return merged;
}

function reasoningEffortFor(model: Model<any>, thinkingLevel: ThinkingLevel): string | undefined {
  if (thinkingLevel === "off" || !model.reasoning) return undefined;
  if (model.thinkingLevelMap && model.thinkingLevelMap[thinkingLevel] === null) {
    throw new Error(`${model.provider}/${model.id} does not support thinking level '${thinkingLevel}'`);
  }

  switch (model.api) {
    case "openai-responses":
    case "azure-openai-responses":
    case "openai-codex-responses":
    case "openai-completions":
      return thinkingLevel;
    default:
      return undefined;
  }
}

function assistantText(response: AssistantMessage): string {
  return response.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

export async function runLane(params: {
  lane: LaneName;
  config: LaneResolvedConfig;
  prompt: string;
  systemPrompt: string;
  ctx: ExtensionContext;
  signal: AbortSignal;
  onTextDelta?: (delta: string) => void;
}): Promise<LaneResult> {
  const reference = parseModelReference(params.config.model);
  if (!reference) throw new Error(`Invalid model reference '${params.config.model}'; expected provider/model`);
  const model = params.ctx.modelRegistry.find(reference.provider, reference.modelId);
  if (!model) throw new Error(`Model not found: ${params.config.model}`);

  const reasoningEffort = reasoningEffortFor(model, params.config.thinkingLevel);
  const started = performance.now();
  const requestContext = {
    systemPrompt: params.systemPrompt,
    messages: [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: params.prompt }],
        timestamp: Date.now(),
      },
    ],
  };
  const sessionId = uuidv7();
  const sessionHeaders = openCodeSessionHeaders(model, sessionId);
  // Never derive an LLM generation cap from the desired checkpoint size.
  // The provider/model maximum is the only output ceiling we request.
  const baseOptions: ProviderStreamOptions = {
    maxTokens: model.maxTokens,
    signal: params.signal,
    cacheRetention: "none",
    sessionId,
    ...(sessionHeaders ? { headers: sessionHeaders } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };

  let response: AssistantMessage | undefined;
  const registryRuntime = params.ctx.modelRegistry as unknown as Record<string, unknown>;
  const canObserveStream =
    Boolean(params.onTextDelta) &&
    typeof registryRuntime.getProvider === "function" &&
    typeof registryRuntime.getApiKeyAndHeaders === "function";

  if (!canObserveStream) {
    // Streaming progress is optional. Older/alternate vanilla Pi hosts can use
    // the stable completion facade and still expose lane start/done/merge state.
    response = await params.ctx.modelRegistry.complete(model, requestContext, baseOptions);
  } else {
    // Current Pi's ModelRegistry exposes complete() but not stream(). Its public
    // provider/auth accessors let us invoke the same composed provider and observe
    // text deltas. ModelRuntime.complete() itself is stream(...).result().
    const provider = params.ctx.modelRegistry.getProvider(model.provider);
    if (!provider) throw new Error(`Provider not found: ${model.provider}`);
    const auth = await params.ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) throw new Error(`${params.lane} lane auth failed: ${auth.error}`);

    const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
    const headers = mergeProviderHeaders(auth.headers, sessionHeaders);
    const options: ProviderStreamOptions = {
      ...baseOptions,
      ...(auth.apiKey !== undefined ? { apiKey: auth.apiKey } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(auth.env !== undefined ? { env: auth.env } : {}),
    };

    const stream = provider.stream(requestModel, requestContext, options);
    for await (const event of stream) {
      if (event.type === "text_delta") {
        params.onTextDelta?.(event.delta);
        continue;
      }
      if (event.type === "done") {
        response = event.message;
        continue;
      }
      if (event.type === "error") {
        response = event.error;
      }
    }

    if (!response) throw new Error(`${params.lane} lane stream ended without a final response`);
  }
  if (params.signal.aborted || response.stopReason === "aborted") {
    throw new Error(`${params.lane} lane aborted`);
  }
  if (response.stopReason === "error") {
    throw new Error(`${params.lane} lane failed: ${response.errorMessage || "provider error"}`);
  }
  if (response.stopReason === "length") {
    throw new Error(`${params.lane} lane reached the provider/model output limit (${model.maxTokens} tokens); refusing to persist a partial checkpoint`);
  }
  if (response.content.some((part) => part.type === "toolCall")) {
    throw new Error(`${params.lane} lane attempted to call a tool`);
  }

  const text = assistantText(response);
  if (!text) throw new Error(`${params.lane} lane returned empty output`);

  return {
    lane: params.lane,
    text,
    usage: response.usage,
    model: `${model.provider}/${model.id}`,
    thinkingLevel: params.config.thinkingLevel,
    durationMs: Math.round(performance.now() - started),
  };
}

export function combineUsage(usages: Usage[]): Usage | undefined {
  const [first, ...rest] = usages;
  if (!first) return undefined;
  return rest.reduce<Usage>((sum, usage) => ({
    input: sum.input + usage.input,
    output: sum.output + usage.output,
    cacheRead: sum.cacheRead + usage.cacheRead,
    cacheWrite: sum.cacheWrite + usage.cacheWrite,
    ...(sum.cacheWrite1h !== undefined || usage.cacheWrite1h !== undefined
      ? { cacheWrite1h: (sum.cacheWrite1h ?? 0) + (usage.cacheWrite1h ?? 0) }
      : {}),
    ...(sum.reasoning !== undefined || usage.reasoning !== undefined
      ? { reasoning: (sum.reasoning ?? 0) + (usage.reasoning ?? 0) }
      : {}),
    totalTokens: sum.totalTokens + usage.totalTokens,
    cost: {
      input: sum.cost.input + usage.cost.input,
      output: sum.cost.output + usage.cost.output,
      cacheRead: sum.cost.cacheRead + usage.cost.cacheRead,
      cacheWrite: sum.cost.cacheWrite + usage.cost.cacheWrite,
      total: sum.cost.total + usage.cost.total,
    },
  }), first);
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function deterministicMerge(params: {
  audit: LaneResult;
  execution: LaneResult;
  deterministic: DeterministicState;
  renderBudgets: DeterministicRenderBudgets;
  isSplitTurn: boolean;
}): string {
  const deterministic = renderDeterministicState(params.deterministic, params.renderBudgets);
  return [
    "# Compaction Checkpoint",
    "",
    "## Work-State Audit",
    // LLM lane outputs are deliberately never clipped by deterministic target fitting.
    params.audit.text.trim(),
    "",
    "## Execution State",
    params.execution.text.trim(),
    ...(deterministic ? ["", "## Deterministic State", deterministic] : []),
    ...(params.isSplitTurn ? ["", "## Split-turn Context", SPLIT_TURN_NOTE] : []),
  ].join("\n");
}

function budgetFloors(state: DeterministicState, max: DeterministicRenderBudgets): DeterministicRenderBudgets {
  return {
    gitStateChars: state.git ? Math.min(max.gitStateChars, 800) : 0,
    editedFilesChars: state.traceEditedFiles.length > 0 ? Math.min(max.editedFilesChars, 1_200) : 0,
    readFilesChars: state.traceReadFiles.length > 0 ? Math.min(max.readFilesChars, 240) : 0,
    userMessagesChars: state.userMessages.length > 0 ? Math.min(max.userMessagesChars, 6_400) : 0,
    userArtifactReferencesChars: (state.knownUserArtifactIds?.length ?? state.userArtifacts?.length ?? 0) > 0
      ? Math.min(max.userArtifactReferencesChars, 1_000)
      : 0,
    subagentRosterChars: state.subagentRoster?.agents.length ? Math.min(max.subagentRosterChars ?? 0, 260) : 0,
    backgroundRosterChars: state.backgroundRoster?.tasks.length ? Math.min(max.backgroundRosterChars ?? 0, 230) : 0,
  };
}

function interpolateBudgets(
  floors: DeterministicRenderBudgets,
  max: DeterministicRenderBudgets,
  fraction: number,
): DeterministicRenderBudgets {
  const pick = (floor: number, ceiling: number) => floor + Math.floor((ceiling - floor) * fraction);
  return {
    gitStateChars: pick(floors.gitStateChars, max.gitStateChars),
    editedFilesChars: pick(floors.editedFilesChars, max.editedFilesChars),
    readFilesChars: pick(floors.readFilesChars, max.readFilesChars),
    userMessagesChars: pick(floors.userMessagesChars, max.userMessagesChars),
    userArtifactReferencesChars: pick(floors.userArtifactReferencesChars, max.userArtifactReferencesChars),
    subagentRosterChars: pick(floors.subagentRosterChars ?? 0, max.subagentRosterChars ?? 0),
    backgroundRosterChars: pick(floors.backgroundRosterChars ?? 0, max.backgroundRosterChars ?? 0),
  };
}

/**
 * Fit only deterministic sections to the requested post-compaction target.
 * Both LLM lane summaries are immutable/high-priority. If even the category
 * floors plus those summaries exceed the target, return them intact and report
 * targetExceeded rather than destroying the useful checkpoint.
 */
export function fitCheckpointToTarget(params: {
  audit: LaneResult;
  execution: LaneResult;
  deterministic: DeterministicState;
  maxRenderBudgets: DeterministicRenderBudgets;
  isSplitTurn: boolean;
  estimatedRetainedTokens: number;
  targetPostCompactTokens: number;
  fixedContextTokens?: number;
}): {
  summary: string;
  renderBudgets: DeterministicRenderBudgets;
  estimatedTokensAfter: number;
  targetExceeded: boolean;
  minimumEstimatedTokensAfter: number;
} {
  const build = (renderBudgets: DeterministicRenderBudgets) => deterministicMerge({
    audit: params.audit,
    execution: params.execution,
    deterministic: params.deterministic,
    renderBudgets,
    isSplitTurn: params.isSplitTurn,
  });
  const estimateAfter = (summary: string) => (params.fixedContextTokens ?? 0) + params.estimatedRetainedTokens + Math.ceil(summary.length / 4);
  const floors = budgetFloors(params.deterministic, params.maxRenderBudgets);
  const floorSummary = build(floors);
  const floorEstimate = estimateAfter(floorSummary);

  let renderBudgets = params.maxRenderBudgets;
  let summary = build(renderBudgets);
  let estimatedTokensAfter = estimateAfter(summary);
  if (estimatedTokensAfter <= params.targetPostCompactTokens) {
    return { summary, renderBudgets, estimatedTokensAfter, targetExceeded: false, minimumEstimatedTokensAfter: floorEstimate };
  }

  if (floorEstimate > params.targetPostCompactTokens) {
    return {
      summary: floorSummary,
      renderBudgets: floors,
      estimatedTokensAfter: floorEstimate,
      targetExceeded: true,
      minimumEstimatedTokensAfter: floorEstimate,
    };
  }

  // Find the richest balanced deterministic rendering that still fits. Scaling
  // all categories together prevents Git, user history or file lists from
  // consuming the whole remainder of the target.
  let low = 0;
  let high = 1;
  let bestBudgets = floors;
  let bestSummary = floorSummary;
  let bestEstimate = floorEstimate;
  for (let i = 0; i < 12; i++) {
    const mid = (low + high) / 2;
    const candidateBudgets = interpolateBudgets(floors, params.maxRenderBudgets, mid);
    const candidateSummary = build(candidateBudgets);
    const candidateEstimate = estimateAfter(candidateSummary);
    if (candidateEstimate <= params.targetPostCompactTokens) {
      low = mid;
      bestBudgets = candidateBudgets;
      bestSummary = candidateSummary;
      bestEstimate = candidateEstimate;
    } else {
      high = mid;
    }
  }
  return {
    summary: bestSummary,
    renderBudgets: bestBudgets,
    estimatedTokensAfter: bestEstimate,
    targetExceeded: false,
    minimumEstimatedTokensAfter: floorEstimate,
  };
}

export function makeOneRoundDetails(params: {
  laneResults: LaneResult[];
  wallTimeMs: number;
  keepRecentTokens: number;
  effectiveRecentTokenBudget: number;
  targetPostCompactTokens: number;
  estimatedTokensAfter: number;
  targetExceeded: boolean;
  systemTokens?: number;
  providerOverheadTokens?: number;
  laneOutputBudgetTokens?: number;
  minimumEstimatedTokensAfter?: number;
  renderBudgets: DeterministicRenderBudgets;
  boundaryMode: "whole-turn" | "split-turn" | "pi-fallback";
  retainedTurns: number;
  estimatedRetainedTokens: number;
  isSplitTurn: boolean;
  deterministic: DeterministicState;
}): OneRoundDetails {
  return {
    plugin: "pi-one-round-compaction",
    version: 6,
    lanes: params.laneResults.map((result) => ({
      lane: result.lane,
      model: result.model,
      thinkingLevel: result.thinkingLevel,
      durationMs: result.durationMs,
      usage: result.usage,
    })),
    wallTimeMs: params.wallTimeMs,
    keepRecentTokens: params.keepRecentTokens,
    effectiveRecentTokenBudget: params.effectiveRecentTokenBudget,
    targetPostCompactTokens: params.targetPostCompactTokens,
    estimatedTokensAfter: params.estimatedTokensAfter,
    targetExceeded: params.targetExceeded,
    ...(params.systemTokens !== undefined ? { systemTokens: params.systemTokens } : {}),
    ...(params.providerOverheadTokens !== undefined ? { providerOverheadTokens: params.providerOverheadTokens } : {}),
    ...(params.laneOutputBudgetTokens !== undefined ? { laneOutputBudgetTokens: params.laneOutputBudgetTokens } : {}),
    ...(params.minimumEstimatedTokensAfter !== undefined ? { minimumEstimatedTokensAfter: params.minimumEstimatedTokensAfter } : {}),
    renderBudgets: params.renderBudgets,
    boundaryMode: params.boundaryMode,
    retainedTurns: params.retainedTurns,
    estimatedRetainedTokens: params.estimatedRetainedTokens,
    isSplitTurn: params.isSplitTurn,
    readFiles: params.deterministic.readFiles,
    modifiedFiles: params.deterministic.modifiedFiles,
    traceReadFiles: params.deterministic.traceReadFiles,
    traceEditedFiles: params.deterministic.traceEditedFiles,
    userMessages: params.deterministic.userMessages,
    knownUserArtifactIds: params.deterministic.knownUserArtifactIds ?? (params.deterministic.userArtifacts ?? []).map((artifact) => artifact.id),
    knownUserArtifacts: params.deterministic.knownUserArtifacts ?? (params.deterministic.userArtifacts ?? []).flatMap((artifact) => artifact.sourceSessionId ? [{ id: artifact.id, sourceSessionId: artifact.sourceSessionId }] : [{ id: artifact.id }]),
    durableUserReferences: params.deterministic.durableUserReferences ?? [],
    ...(params.deterministic.git ? { git: params.deterministic.git } : {}),
  };
}

export function emptyUsageForTests(): Usage {
  return zeroUsage();
}

export function findLatestPreviousSummary(branchEntries: SessionEntry[]): string | undefined {
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    const entry = branchEntries[i]!;
    if (entry.type === "compaction") return entry.summary;
  }
  return undefined;
}
