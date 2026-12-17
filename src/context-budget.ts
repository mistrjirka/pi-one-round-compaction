import * as ai from "@earendil-works/pi-ai";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { computeEffectiveRecentTokenBudget, type WholeTurnPreparation } from "./core.js";
import { prepareWholeTurnCompactionWithUnderfillRecovery } from "./retention.js";

type ContextMessage = ReturnType<typeof codingAgent.sessionEntryToContextMessages>[number];
type SystemSnapshot = {
  role: "system";
  content: unknown;
  sections?: Record<string, string | null>;
  toolsAdded?: Array<{ name: string; [key: string]: unknown }>;
  toolsRemoved?: Array<{ name: string }>;
  timestamp?: number;
};

type Projection = { messages: ContextMessage[] };
type Project = (entries: SessionEntry[], leafId?: string | null) => Projection;
const project = (codingAgent as unknown as { buildSessionProjection?: Project }).buildSessionProjection;
const currentSystem = (ai as unknown as {
  getCurrentSystemMessage?: (messages: readonly { role: string }[]) => SystemSnapshot | undefined;
}).getCurrentSystemMessage;

const charsToTokens = (chars: number) => Math.ceil(chars / 4);
function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((n, block) => n + (block?.type === "text" && typeof block.text === "string" ? block.text.length : block?.type === "image" ? 4800 : 0), 0);
}

/** Same system-message estimator as managed Pi. Count a resolved tool set once. */
export function estimateSystemSnapshot(snapshot: SystemSnapshot | undefined): number {
  if (!snapshot) return 0;
  const sectionChars = Object.values(snapshot.sections ?? {}).reduce((n, value) => n + (value?.length ?? 0), 0);
  return charsToTokens(textLength(snapshot.content) + sectionChars
    + (snapshot.toolsAdded?.length ? JSON.stringify(snapshot.toolsAdded).length : 0));
}

function projectBranch(entries: SessionEntry[]): Projection | undefined {
  if (!project || !entries.length) return undefined;
  try {
    return project(entries, entries.at(-1)!.id);
  } catch {
    // Older/embedded hosts may not have a canonical projection API.
    return undefined;
  }
}

function systemFromProjection(projection: Projection | undefined): SystemSnapshot | undefined {
  return projection && currentSystem ? currentSystem(projection.messages) : undefined;
}

function liveSystemEstimate(pi: ExtensionAPI, ctx: ExtensionContext): number {
  const prompt = ctx.getSystemPrompt?.() ?? "";
  const active = new Set(pi.getActiveTools?.() ?? []);
  const tools = (pi.getAllTools?.() ?? []).filter(t => active.has(t.name))
    .map(t => ({ name: t.name, description: t.description, parameters: t.parameters }));
  return charsToTokens(prompt.length + (tools.length ? JSON.stringify(tools).length : 0));
}

export function estimateProjectedConversation(projection: Projection): number {
  return projection.messages.reduce((n, message) =>
    n + ((message.role as string) === "system" ? 0 : codingAgent.estimateTokens(message)), 0);
}

/** Calibrate only from an observed first post-compaction request to the same
 * provider/model. This is a conservative residual, not an exact tokenizer or
 * proof that all residual tokens are fixed SDK overhead. */
export function estimateObservedProviderOverhead(
  entries: SessionEntry[],
  model: { provider: string; id: string } | undefined,
  systemTokens: number,
): number {
  if (!model || !project || !currentSystem) return 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type !== "compaction") continue;
    for (let j = i + 1; j < entries.length; j++) {
      const entry = entries[j]!;
      if (entry.type === "compaction") break;
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      const message = entry.message;
      if (message.stopReason === "error" || message.stopReason === "aborted" || !message.usage?.totalTokens) continue;
      // Do not mistake later requests or another provider's usage for this one.
      if (message.provider !== model.provider || message.model !== model.id) break;
      const before = projectBranch(entries.slice(0, j));
      if (!before) break;
      const beforeSystem = estimateSystemSnapshot(systemFromProjection(before));
      if (beforeSystem <= 0 || Math.abs(beforeSystem - systemTokens) > Math.max(256, systemTokens * 0.05)) break;
      const usage = message.usage;
      const actual = usage.input + usage.cacheRead + usage.cacheWrite;
      if (!Number.isFinite(actual) || actual <= 0) break;
      return Math.max(0, actual - beforeSystem - estimateProjectedConversation(before));
    }
  }
  return 0;
}

export function planContextBudget(params: {
  tokensBefore?: number;
  targetPostCompactTokens: number;
  keepRecentTokens: number;
  deterministicReserveChars: number;
  systemTokens: number;
  providerOverheadTokens: number;
}) {
  const fixedContextTokens = params.systemTokens + params.providerOverheadTokens;
  const available = Math.max(0, params.targetPostCompactTokens - fixedContextTokens);
  // Budget visible summary text, not model reasoning tokens. Two independent
  // lanes receive a soft target; never persist a provider-truncated checkpoint.
  const laneOutputBudgetTokens = Math.max(2000, Math.min(6000, Math.floor(available * 0.30)));
  const effectiveRecentTokenBudget = computeEffectiveRecentTokenBudget({
    // For large conversations reserve dialogue independently of the soft target.
    // Keep at least half the observed pre-compact space free for subsequent work.
    ...params, fixedContextTokens,
    minimumRecentTokens: Math.min(12000, Math.max(0, Math.floor((params.tokensBefore ?? 0) / 2)
      - fixedContextTokens - 10000 - Math.ceil(params.deterministicReserveChars / 4))),
    summaryReserveTokens: laneOutputBudgetTokens,
  });
  return { fixedContextTokens, laneOutputBudgetTokens, effectiveRecentTokenBudget };
}

export function inspectContextBudget(pi: ExtensionAPI, ctx: ExtensionContext, entries: SessionEntry[]) {
  const snapshot = systemFromProjection(projectBranch(entries));
  const systemTokens = Math.max(estimateSystemSnapshot(snapshot), liveSystemEstimate(pi, ctx));
  // Use the canonical snapshot for historical calibration (live declarations can
  // include newly loaded tools, in which case historical overhead is less useful).
  const providerOverheadTokens = estimateObservedProviderOverhead(entries, ctx.model, systemTokens);
  return { snapshot, systemTokens, providerOverheadTokens };
}

/** Rebuild the proposed checkpoint without writing to the session. This counts
 * edits and deferred completions that raw entry-length estimates can miss. */
export function projectedRetainedTokens(entries: SessionEntry[], firstKeptEntryId: string,
  snapshot: SystemSnapshot | undefined): number | undefined {
  if (!project || !entries.length) return undefined;
  let id = "__one_round_budget_preview__";
  while (entries.some(entry => entry.id === id)) id += "_";
  const checkpoint = {
    type: "compaction", id, parentId: entries.at(-1)!.id, timestamp: new Date().toISOString(),
    summary: "", firstKeptEntryId, tokensBefore: 0, ...(snapshot ? { systemMessage: snapshot } : {}),
  } as unknown as SessionEntry;
  const projected = projectBranch([...entries, checkpoint]);
  if (!projected) return undefined;
  return projected.messages.reduce((n, message) => n +
    (["system", "compactionSummary"].includes(message.role as string) ? 0 : codingAgent.estimateTokens(message)), 0);
}

type CompactionEvent = Parameters<typeof prepareWholeTurnCompactionWithUnderfillRecovery>[0];

/** Never let underfill recovery spend the whole target on raw history. If the
 * canonical projection grows because of tool completions or edits, try smaller
 * safe cuts before running either summarizer. Keep the best valid cut, even
 * when the final indivisible call/result cannot fit. */
export function selectBudgetedBoundary(event: CompactionEvent, budget: number,
  snapshot: SystemSnapshot | undefined): WholeTurnPreparation {
  const prepare = (limit: number) => {
    const boundary = prepareWholeTurnCompactionWithUnderfillRecovery(event, limit, limit);
    const retained = projectedRetainedTokens(event.branchEntries, boundary.firstKeptEntryId, snapshot);
    return retained === undefined ? boundary : { ...boundary, estimatedRetainedTokens: retained };
  };
  let best = prepare(budget);
  if (best.estimatedRetainedTokens <= budget) return best;
  // Bounded search. The nominal selector can under/overestimate edited messages;
  // remeasure every candidate through the same canonical projection.
  for (const limit of [...new Set([Math.floor(budget / 2), Math.floor(budget / 4), 0])]) {
    const candidate = prepare(limit);
    if (candidate.messagesToSummarize.length && candidate.estimatedRetainedTokens < best.estimatedRetainedTokens) best = candidate;
    if (best.estimatedRetainedTokens <= budget) break;
  }
  return best;
}
