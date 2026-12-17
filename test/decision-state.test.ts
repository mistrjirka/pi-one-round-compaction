import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildLanePrompt,
  collectUserMessageLedger,
  compactPreviousSummaryForPrompt,
  deterministicMerge,
  emptyUsageForTests,
  type DeterministicState,
  type LaneName,
  type LaneResult,
} from "../src/core.js";
import { EXECUTION_LANE_PROMPT, WORK_AUDIT_LANE_PROMPT } from "../src/prompts.js";

const budgets = {
  gitStateChars: 0, editedFilesChars: 0, readFilesChars: 0,
  userMessagesChars: 4_000, userArtifactReferencesChars: 0,
};
const emptyState: DeterministicState = {
  readFiles: [], modifiedFiles: [], traceReadFiles: [], traceEditedFiles: [], userMessages: [],
};
function lane(name: LaneName, text: string): LaneResult {
  return { lane: name, text, usage: emptyUsageForTests(), model: "fixture", thinkingLevel: "off", durationMs: 0 };
}
function prompt(name: LaneName, previousSummary: string, conversation = "[User]: Continue local validation."): string {
  return buildLanePrompt({
    lane: name, lanePrompt: name === "audit" ? WORK_AUDIT_LANE_PROMPT : EXECUTION_LANE_PROMPT,
    serializedConversation: conversation, previousSummary, customInstructions: undefined,
    deterministic: emptyState, renderBudgets: budgets, isSplitTurn: false,
  });
}

// A sanitized regression: a local-only development choice was followed by a
// stale request for deployment clarification. Deployment is a separate scope.
const answeredAudit = `## Active Obligations
- Validate the local preview.

## Obligation Status
- Local preview: PARTIAL; validation still required.

## Decisions That Still Matter
- Storage: local JSON only. No shared database writes. Source: session=fixture message=user-local-json, "For now use the local JSON file".

## Question Status
- Storage choice: ANSWERED, local JSON; source message=user-local-json.
- Migration: DEFERRED, another owner handles it; source message=user-migration-owner.
- Preview font: OPEN, no user choice yet; source message=assistant-font-question.

## Contradictions / Unsupported Claims
- The old request to choose a migration environment does not block local preview validation.

## Do-Not-Repeat Knowledge
- Do not ask the storage question again.

## Important Unknowns
- Preview font remains unanswered.`;
const staleExecution = `## Continuation Anchor
- Ask which environment migration should target.

## Remaining / Immediate Next Actions
- Ask which environment migration should target.
- Validate the local preview.`;

function checkpoint(audit: string, execution: string, state = emptyState): string {
  return deterministicMerge({
    audit: lane("audit", audit), execution: lane("execution", execution),
    deterministic: state, renderBudgets: budgets, isSplitTurn: false,
  });
}

test("both lanes retain an answered decision and its source across repeated compaction without raw user turns", () => {
  let prior = checkpoint(answeredAudit, staleExecution);
  for (let round = 0; round < 3; round++) {
    for (const name of ["audit", "execution"] as const) {
      const input = prompt(name, prior);
      assert.match(input, /Storage choice: ANSWERED, local JSON; source message=user-local-json/);
      assert.match(input, /Migration: DEFERRED, another owner handles it/);
      assert.match(input, /Preview font: OPEN, no user choice yet/);
    }
    // Exercise the real lane carry-forward and checkpoint merge. There is no
    // raw ledger available to accidentally mask a lost historical answer.
    prior = checkpoint(
      compactPreviousSummaryForPrompt(prior, "audit")!,
      compactPreviousSummaryForPrompt(prior, "execution")!,
    );
  }
});

test("a native old checkpoint exposes decisions to execution without deleting ambiguous old questions", () => {
  const old = `## Goal
Implement a local preview.
## Constraints & Preferences
Local development only, no database writes.
## Key Decisions
Storage: local JSON. Source message=user-local-json.
## Next Steps
Ask which environment the later demo will use.
## Open Questions
The demo environment is not yet known.`;
  const input = prompt("execution", old);
  assert.match(input, /Storage: local JSON\. Source message=user-local-json/);
  assert.match(input, /The demo environment is not yet known/);
  assert.match(input, /Ask which environment the later demo will use/);
  // Reconciliation is semantic. The parser must not assume local development
  // answers a separate demo question and silently delete it.
});

test("free-form old cache summaries survive switching to either extension lane", () => {
  const old = "Earlier checkpoint: storage was answered as local JSON. Source: user-local-json. Preview font is still unknown.";
  for (const name of ["audit", "execution"] as const) {
    const input = prompt(name, old);
    assert.match(input, /Unstructured legacy checkpoint evidence \(fallible\)/);
    assert.match(input, /storage was answered as local JSON/);
    assert.match(input, /Source: user-local-json/);
    assert.match(input, /Preview font is still unknown/);
  }
});

test("new user choices and adjacent short-answer context remain alongside prior answers for reconciliation", () => {
  const old = checkpoint(answeredAudit, staleExecution);
  const dialogue = "[Assistant]: Change the preview font to sans-serif?\n\n[User]: Yes.\n\n[User]: Keep storage local; do not take over migration.";
  for (const name of ["audit", "execution"] as const) {
    const input = prompt(name, old, dialogue);
    assert.ok(input.includes(dialogue));
    assert.match(input, /Preview font: OPEN/);
    assert.match(input, /Storage choice: ANSWERED/);
  }
});

function userEntry(id: string, text: string, timestamp: number): SessionEntry {
  return { type: "message", id, parentId: null, timestamp: new Date(timestamp).toISOString(),
    message: { role: "user", content: text, timestamp } };
}
function oldCheckpoint(version: number, records: unknown[]): SessionEntry {
  return { type: "compaction", id: "old-checkpoint", parentId: null, timestamp: new Date(2).toISOString(),
    summary: "Old checkpoint", firstKeptEntryId: "kept", tokensBefore: 100,
    details: { plugin: "pi-one-round-compaction", version, userMessages: records } };
}

for (const version of [4, 5, 6]) {
  test(`v${version} records without message IDs still load, and original raw entries add recoverable locators`, () => {
    const old = { timestamp: 1, text: "Use local JSON", originalChars: 14, trimmed: false };
    const kept = userEntry("kept", "Continue", 3);
    const historical = oldCheckpoint(version, [old]);
    const fallback = collectUserMessageLedger([historical, kept], "kept", 900, "current-session");
    assert.deepEqual(fallback, [old]);
    const recovered = collectUserMessageLedger([userEntry("user-local-json", old.text, 1), historical, kept], "kept", 900, "current-session");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.entryId, "user-local-json");
    assert.equal(recovered[0]?.sourceSessionId, "current-session");
    const next = oldCheckpoint(6, recovered);
    assert.deepEqual(collectUserMessageLedger([next, kept], "kept", 900), recovered);
    const summary = checkpoint(answeredAudit, staleExecution, { ...emptyState, userMessages: recovered });
    assert.match(summary, /S1=current-session\n\[S1\/user-local-json\]/);
    assert.match(summary, /Use local JSON/);
  });
}

test("700 messages retain twenty previews with unambiguous fork locators and visible corrections", async () => {
  const {renderUserMessageLedger} = await import("../src/core.js");
  const entries = Array.from({length:700},(_,i)=>({timestamp:i,entryId:String(i),sourceSessionId:i<695?"parent":"fork",
    originalChars:1010,trimmed:false,text:"x".repeat(1000)+" correction"}));
  const rendered=renderUserMessageLedger(entries,3000);
  assert.ok(rendered.length<=3000);
  assert.equal(rendered.match(/correction/g)?.length,20);
  assert.equal(rendered.match(/=parent/g)?.length,1);
  assert.match(rendered,/S1\/680/);
  assert.match(rendered,/S2\/699/);
  assert.doesNotMatch(rendered,/S1\/679/);
  assert.equal(entries.length,700);
});

test("fork keeps original source while refreshing message text", () => {
  const parent = userEntry("id", "original", 1);
  const prior = collectUserMessageLedger([parent],"end",900,"parent");
  const child = collectUserMessageLedger([parent,oldCheckpoint(6,prior)],"end",900,"child");
  assert.deepEqual(child,prior);
});

test("split reply excludes tool results and private blocks and stops at the next question",async()=>{
  const {lastSplitReply}=await import("../src/core.js");
  const a={role:"assistant",content:[{type:"thinking",thinking:"hidden"},{type:"text",text:"already answered"}]};
  assert.equal(lastSplitReply([a,{role:"toolResult",content:"log"}] as never),"already answered");
  assert.equal(lastSplitReply([a,{role:"user",content:"new question"}] as never),undefined);
});

test("oversized pasted log retains the closing correction across compactions", async () => {
  const {renderUserMessageLedger}=await import("../src/core.js");
  const source=userEntry("text","start " + "x".repeat(19000) + " cancel training",1);
  const first=collectUserMessageLedger([source],"end",2000,"session");
  const next=collectUserMessageLedger([oldCheckpoint(6,first)],"end",2000,"session");
  assert.match(renderUserMessageLedger(next,600),/cancel training/);
});
