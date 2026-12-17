import assert from "node:assert/strict";
import test from "node:test";
import * as codingAgent from "@earendil-works/pi-coding-agent";
import {
  estimateSystemSnapshot, inspectContextBudget, planContextBudget, selectBudgetedBoundary,
  projectedRetainedTokens, estimateObservedProviderOverhead,
} from "../src/context-budget.js";
import { emptyUsageForTests, fitCheckpointToTarget, buildLanePrompt, type LaneResult } from "../src/core.js";

const timestamp = new Date().toISOString();
const system = { role: "system" as const, content: "", sections: { instructions: "s".repeat(38_437) },
  toolsAdded: [{ name: "tool", description: "t".repeat(53_170), parameters: {} }], timestamp: 0 };
const budgets = { gitStateChars: 4000, editedFilesChars: 6000, readFilesChars: 1000, userMessagesChars: 16000, userArtifactReferencesChars: 0 };
const deterministic = { readFiles: [], modifiedFiles: [], traceReadFiles: [], traceEditedFiles: [], userMessages: [] };
const lane = (name: "audit" | "execution", length = 4000): LaneResult => ({
  lane: name, text: name + " ".repeat(1) + "x".repeat(length), model: "test/model", durationMs: 1,
  thinkingLevel: "low", usage: emptyUsageForTests(),
});
const entry = (id: string, parentId: string | null, message: object) => ({ type: "message", id, parentId, timestamp, message });
const assistant = (content: object[], input = 0, provider = "test") => ({
  role: "assistant", content, api: "openai-responses", provider, model: "model",
  usage: { ...emptyUsageForTests(), input, totalTokens: input }, stopReason: "stop", timestamp: 0,
});
const text = (s: string) => ({ type: "text", text: s });
const toolCall = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });
const result = (id: string, size: number) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [text("r".repeat(size))], isError: false, timestamp: 0 });
const entries = [
  entry("sys", null, system),
  entry("user", "sys", { role: "user", content: "x".repeat(40000), timestamp: 0 }),
  entry("a", "user", assistant([toolCall("t1")])),
  entry("t1", "a", result("t1", 40000)),
  entry("b", "t1", assistant([toolCall("t2")])),
  entry("t2", "b", result("t2", 7800)),
];
const event = {
  branchEntries: entries,
  preparation: { firstKeptEntryId: "a", messagesToSummarize: [], turnPrefixMessages: [],
    settings: { keepRecentTokens: 20000 }, tokensBefore: 256000, isSplitTurn: true },
} as never;

test("20k target with the recorded 22.9k system floor leaves no discretionary raw history", () => {
  const plan = planContextBudget({ targetPostCompactTokens: 20000, keepRecentTokens: 20000,
    deterministicReserveChars: 27000, systemTokens: 22912, providerOverheadTokens: 0 });
  assert.equal(plan.fixedContextTokens, 22912);
  assert.equal(plan.effectiveRecentTokenBudget, 0);
  assert.equal(plan.laneOutputBudgetTokens, 2000);
  const boundary = selectBudgetedBoundary(event, plan.effectiveRecentTokenBudget, undefined);
  assert.equal(boundary.firstKeptEntryId, "b");
  assert.ok(boundary.estimatedRetainedTokens >= 1950 && boundary.estimatedRetainedTokens < 2000);
  assert.ok(boundary.messagesToSummarize.every(m => (m.role as string) !== "system"));
  const fitted = fitCheckpointToTarget({
    audit: lane("audit"), execution: lane("execution"), deterministic, maxRenderBudgets: budgets,
    isSplitTurn: true, estimatedRetainedTokens: boundary.estimatedRetainedTokens,
    targetPostCompactTokens: 20000, fixedContextTokens: plan.fixedContextTokens,
  });
  assert.equal(fitted.targetExceeded, true);
  assert.equal(fitted.estimatedTokensAfter, 22912 + boundary.estimatedRetainedTokens + Math.ceil(fitted.summary.length / 4));
  assert.equal(fitted.minimumEstimatedTokensAfter, fitted.estimatedTokensAfter);
  assert.ok(fitted.summary.includes(lane("audit").text) && fitted.summary.includes(lane("execution").text));
});

test("feasible targets reserve system, observed residual, both lanes, deterministic state, and structure", () => {
  const plan = planContextBudget({ targetPostCompactTokens: 60000, keepRecentTokens: 20000,
    deterministicReserveChars: 27000, systemTokens: 22912, providerOverheadTokens: 18000 });
  assert.equal(plan.fixedContextTokens, 40912);
  assert.equal(plan.laneOutputBudgetTokens, 5726);
  assert.equal(plan.effectiveRecentTokenBudget, 5612);
  assert.ok(plan.fixedContextTokens + plan.laneOutputBudgetTokens + 6750 + 1000 + plan.effectiveRecentTokenBudget <= 60000);
  const fitted = fitCheckpointToTarget({
    audit: lane("audit"), execution: lane("execution"), deterministic, maxRenderBudgets: budgets,
    isSplitTurn: false, estimatedRetainedTokens: plan.effectiveRecentTokenBudget,
    targetPostCompactTokens: 60000, fixedContextTokens: plan.fixedContextTokens,
  });
  assert.equal(fitted.targetExceeded, false);
  assert.ok(fitted.estimatedTokensAfter <= 60000);
});

test("legacy API fallback counts prompt and active tool schemas but not inactive tools", () => {
  const pi = { getActiveTools: () => ["active"], getAllTools: () => [
    { name: "active", description: "a".repeat(400), parameters: {} },
    { name: "inactive", description: "i".repeat(40000), parameters: {} },
  ] } as never;
  const ctx = { getSystemPrompt: () => "s".repeat(4000) } as never;
  const measured = inspectContextBudget(pi, ctx, []);
  assert.equal(measured.systemTokens, Math.ceil((4000 + JSON.stringify([{ name: "active", description: "a".repeat(400), parameters: {} }]).length) / 4));
  assert.equal(measured.providerOverheadTokens, 0);
});

test("summary guidance is explicit without a hard truncation instruction", () => {
  const prompt = buildLanePrompt({ lane: "audit", lanePrompt: "Summarize", serializedConversation: "old",
    previousSummary: undefined, customInstructions: undefined, deterministic, renderBudgets: budgets,
    isSplitTurn: false, targetOutputTokens: 1100 });
  assert.match(prompt, /Aim for at most 1100 tokens of visible checkpoint text/);
  assert.match(prompt, /Do not omit essential safety or recovery information/);
});

const managed = typeof (codingAgent as Record<string, unknown>).buildSessionProjection === "function";
test("managed projection counts resolved system sections, schemas and deferred results exactly once", { skip: !managed }, () => {
  const pi = {} as never;
  const ctx = {} as never;
  const snapshot = inspectContextBudget(pi, ctx, entries as never);
  assert.equal(snapshot.systemTokens, estimateSystemSnapshot(system));
  assert.equal(projectedRetainedTokens(entries as never, "b", snapshot.snapshot),
    codingAgent.estimateTokens(entries[4]!.message as never) + codingAgent.estimateTokens(entries[5]!.message as never));
  const later = { type: "tool_completion", id: "completion", parentId: "t2", timestamp,
    targetId: "t2", toolCallId: "t2", toolName: "read", result: { content: [text("z".repeat(20000))], isError: false } };
  const full = [...entries, later] as never;
  assert.ok(projectedRetainedTokens(full, "b", snapshot.snapshot)! >= 5000);
});

test("managed calibration uses only same-model first post-compaction input and does not double-count cache", { skip: !managed }, () => {
  const snapshot = inspectContextBudget({} as never, {} as never, entries as never);
  const cp = { type: "compaction", id: "c", parentId: "t2", timestamp, summary: "x".repeat(4000),
    firstKeptEntryId: "b", tokensBefore: 256000, systemMessage: snapshot.snapshot };
  const retained = projectedRetainedTokens(entries as never, "b", snapshot.snapshot)!;
  const expected = 18000;
  const measured = snapshot.systemTokens + retained + 1000 + expected;
  const reply = entry("reply", "c", assistant([text("ok")], measured));
  const branch = [...entries, cp, reply] as never;
  assert.equal(estimateObservedProviderOverhead(branch, { provider: "test", id: "model" }, snapshot.systemTokens), expected);
  assert.equal(estimateObservedProviderOverhead(branch, { provider: "other", id: "model" }, snapshot.systemTokens), 0);
});

test("large contexts protect dialogue while respecting the configured cap and small contexts", () => {
  const plan = (tokensBefore:number,keepRecentTokens=20000) => planContextBudget({
    tokensBefore, keepRecentTokens, targetPostCompactTokens:20000, systemTokens:23003,
    providerOverheadTokens:0, deterministicReserveChars:32000,
  }).effectiveRecentTokenBudget;
  assert.equal(plan(256000),12000);
  assert.equal(plan(256000,3000),3000);
  assert.equal(plan(256000,0),0);
  assert.equal(plan(64000),0);
});
