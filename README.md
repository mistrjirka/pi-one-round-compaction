# pi-one-round-compaction

Context compaction for Pi Coding Agent using **two parallel LLM calls in one round** plus a deterministic merge.

```text
older context
    |
    +--> work-state audit lane -----+
    |                               |
    +--> execution lane ------------+--> deterministic checkpoint
    |                               |
    +--> git/file/user state -------+

+ newest useful raw context retained verbatim
```

Neither LLM call sees the other call's output. There is no LLM verifier/finalizer and no external intent workflow.

## What the two calls preserve

### Work-state audit

The audit lane is deliberately not another general summary. It tracks information that repeated compaction can otherwise silently lose:

- **Active obligations** — accepted work that is still open, partial, blocked, or unknown.
- **Obligation status** — `DONE`, `PARTIAL`, `OPEN`, `BLOCKED`, or `UNKNOWN`, with supporting evidence.
- **Decisions that still matter** — explicit acceptance/rejection, corrections, scope choices, authorization, and priorities.
- **Question status** — `ANSWERED`, `OPEN`, `DEFERRED`, or `SUPERSEDED`, with the current answer or missing fact, its scope, and available source reference.
- **Contradictions / unsupported claims** — for example work disappearing without completion evidence, verification claimed but never run, or approved work being treated as awaiting approval again.
- **Do-not-repeat knowledge** — failed approaches and discoveries worth retaining because losing them would waste work.
- **Important unknowns** — uncertainties that can materially change completion or continuation.

Native human user messages are authoritative for user decisions. Assistant text, generated checkpoints, and tool results are evidence, not user authority.

### Execution

The execution lane tracks the operational handoff:

- continuation anchor and immediate next action;
- completed work relevant to continuation;
- current code/repository state;
- verification state (`PASS` / `FAIL` / `NOT RUN`);
- material discoveries;
- remaining actions.

The checkpoint keeps these lanes separate, then appends deterministic Git/file/user state. Both lanes also receive prior user decisions and question status. This lets the execution lane remove obsolete clarification requests without losing unrelated open questions.

Each compaction reconciles old questions and next actions with later user answers. Answered questions stay answered across repeated checkpoints. Questions about excluded work or another owner's work stay deferred until that work becomes relevant. A storage decision does not imply a separate deployment decision. Available message IDs, session IDs, timestamps, or exact short quotes stay with the answer so it can be checked against history.

These are summarization instructions, not a guarantee of model interpretation. The checkpoint preserves evidence for later verification and does not use keyword rules to delete questions.

## Live subagent continuity

When `@mistrjirka/pi-subagent` **0.5.14 or newer** runs in the same Pi process, compaction obtains a small, read-only snapshot of active **direct** children. The checkpoint records their short `@name`, current `running`/`waiting`/`idle` state, label, and a bounded task description. It excludes exited workers and does not read child transcripts or save their tool state. A missing or older subagent extension causes no roster to be added.

The live roster is rendered within the ordinary deterministic checkpoint budget. Its characters also reserve room before recent raw-context selection, and the final token estimate includes it. If the target is tight, the normal checkpoint fitter shortens the roster along with other deterministic evidence. If even the minimum useful state and both full model summaries cannot fit, compaction reports the existing `targetExceeded` warning instead of silently clipping the summaries.

The roster is a snapshot, not a live monitor. Run `agent_list` after compaction to see updated direct workers, and `agent_recover` after restarting Pi to find saved persistent workers. Nested workers are not included in this direct-child snapshot.

## Running background shell commands at compaction

When `pi-bg-bash` 0.6.x is loaded in the same Pi process, compaction takes a small, read-only snapshot of background commands that are **still running** in the **current session**. The deterministic checkpoint records their `bg-N` task IDs and bounded command strings. It does not read command output, inspect or restart their processes, or copy any log content. Finished or other-session tasks are excluded.

The list shares the same checkpoint token budget as the live subagent roster and the file/user evidence. It reserves space before raw-context retention, and token fitting can shorten it if needed. This is a point-in-time snapshot, not a live monitor: use `bash_tasks` after compaction to refresh the state and `bash_output` for logs.

The adapter reads pi-bg-bash's stable process-local `Symbol.for("pi-bg-bash.registry")` registry. This is an internal compatibility seam, not a Pi public API. If the registry is absent or changes shape, compaction proceeds without the shell-task snapshot rather than failing.

## Compatibility

- Pi Coding Agent `>= 0.84.0` (tested with `0.84.4`)
- Node.js `>= 22.19.0`
- default compaction model: `opencode-go/muse-spark-1.2-contributor`

The compaction work uses Pi public compaction, model-registry, session-entry, and token-estimation APIs. Running pi-bg-bash task continuity additionally uses the read-only, optional registry compatibility seam described above.

## Installation

PiTTy hosts with a compaction-method selector can keep this extension installed while using cache-aware compaction. Select **Two-model extension** to use its two configured lanes. On older hosts, only one extension should return a `session_before_compact` result.

Install:

```bash
pi install git:github.com/mistrjirka/pi-one-round-compaction
```

For a local checkout:

```bash
git clone https://github.com/mistrjirka/pi-one-round-compaction.git
cd pi-one-round-compaction
npm install
pi install "$PWD"
```

Reload Pi and inspect the active configuration:

```text
/reload
/one-round-compaction
```

## Configuration

Global config:

```text
~/.pi/agent/one-round-compaction.json
```

Trusted projects may override it with:

```text
.pi/one-round-compaction.json
```

Example:

```json
{
  "model": "opencode-go/muse-spark-1.2-contributor",
  "thinkingLevel": "low",
  "targetPostCompactTokens": 40000,
  "toolResultChars": 2000,
  "recentControlChars": 16000,
  "includeGitState": true,
  "preflightAutoCompact": true,
  "fallbackToNative": false,
  "lanes": {
    "audit": {
      "thinkingLevel": "medium"
    },
    "execution": {
      "thinkingLevel": "low"
    }
  }
}
```

The audit lane defaults to medium thinking; execution defaults to low. Each lane can independently override only `model` and `thinkingLevel`. There is no configurable or fixed per-lane output-token limit.

Important defaults:

| Setting | Default | Purpose |
|---|---:|---|
| `targetPostCompactTokens` | 40000 | Soft total-context target after compaction, including system prompt, active tools and observed provider overhead |
| `toolResultChars` | 2000 | Base retained chars per older tool result |
| `thinkingChars` | 0 | Older assistant-thinking retention |
| `recentControlChars` | 16000 | Character budget for the latest 20 compacted human-user messages |
| `userMessageChars` | 2000 | Per-message user-ledger cap |
| `userArtifactThresholdChars` | 8000 | Exact oversized user-source archive threshold |
| `userArtifactPreviewChars` | 600 | Archive preview size |
| `userArtifactCandidateChars` | 12000 | Audit-lane source-classification budget |
| `userArtifactReferenceChars` | 4000 | Checkpoint durable-source reference budget |
| `gitStateChars` | 4000 | Rendered Git-state budget |
| `editedFilesChars` | 6000 | Rendered edited-file budget |
| `readFilesChars` | 1000 | Rendered read-file budget |

Unknown configuration keys fail closed.

### Pi recent-context budget

Large sessions reserve up to 12,000 tokens for recent dialogue even when fixed instructions exhaust the soft target. This allowance respects keepRecentTokens and shrinks for small contexts. Safe message boundaries can retain less. Split checkpoints quote up to 1,200 characters of the last visible assistant reply in that turn. The latest 20 compacted user previews share a session key per source. Expand the key and pass session_id and entry_id to session_history for the original. Search by phrase for older messages.

Pi's normal `compaction.keepRecentTokens` is the maximum raw recent-context budget. The extension first estimates the current system prompt and tool declarations, plus a conservative residual from the first request after a previous compaction for the same provider/model and a comparable system loadout, if available. It reserves room for both generated summaries and deterministic state before selecting a safe raw suffix. The two lanes receive independent soft visible-text budgets, but the provider/model maximum remains the hard generation limit. A provider `length` response fails compaction instead of persisting an incomplete summary.

The target is soft: LLM summaries are never clipped merely to hit it. Oversized/tool-heavy turns can be split at provider-safe boundaries rather than retained wholesale. The final estimate includes the full preserved system/tool context and projected recent messages. If the target cannot be reached without removing required instructions, tools, complete tool-call/result pairs, or truncating summaries, the extension reports the minimum for that intact checkpoint and the estimated total. These are estimates, not provider tokenizer counts; the next request can differ. No tools or instructions are disabled automatically.

## Compaction method selection

PiTTy defaults to cache-aware compaction with the active model. When that method is selected, this extension yields both its compaction hook and its context-overflow preflight. Its configuration stays unchanged, and the `user_artifact` recovery tool remains available.

Select **Two-model extension** in PiTTy to restore the configured audit and execution lanes. Hosts without the selector keep this extension's existing behavior. Automatic compaction before cache expiry uses the selected method and reports the reason as `cache-expiry`.

## Zero-reserve preflight

`preflightAutoCompact` defaults to `true`. Before an idle user submission, the extension projects the incoming prompt against the active model context window. If the new prompt would cross the window, compaction runs first. If required compaction fails, the prompt is not sent.

This allows `reserveTokens: 0` without relying on a fixed artificial reserve.

## Oversized exact user sources

Large native human user messages are stored exactly outside normal checkpoint text. The audit lane decides whether a source still matters and classifies it as:

- kind: `plan`, `spec`, `requirements`, `correction`, `log`, `evidence`, or `other`;
- authority: `governing` or `supporting`.

`governing` is reserved for exact current user material that directly controls work. Governing sources are rendered as read-before-work references; supporting sources stay available on demand.

The extension exposes:

```text
user_artifact
```

with `list`, `search`, and paged `read` actions. Exact artifacts survive normal reference archival and forked child sessions can read inherited parent sources without copying them.

## Custom prompts

Global prompt overrides:

```text
~/.pi/agent/one-round-compaction-system.md
~/.pi/agent/one-round-compaction-audit.md
~/.pi/agent/one-round-compaction-execution.md
```

Trusted project overrides use the same filenames under `.pi/`. Project prompts take precedence over global prompts, which take precedence over built-ins.

## Progress / PiTTy

Live compaction progress is observability-only and cannot fail compaction. RPC mode publishes JSON through Pi's `setStatus` surface using:

```text
pi-one-round-compaction.progress.v2
```

The payload is `CompactionProgressV2` from `src/progress.ts`, has `v: 2`, and exposes `audit` and `execution` lanes. The extension also emits `pi-one-round-compaction:progress` in-process. Final persisted compaction data is authoritative; live progress is transient.

## Persisted checkpoint schema

Current plugin details use schema version **6**. They include:

- both lane model/thinking/usage/duration records;
- whole-turn/split-turn retention metadata;
- post-compaction target and estimate;
- cumulative file metadata and the latest 20 compacted human-user messages;
- durable exact-user-source provenance and classifications;
- optional Git state.

Artifact lifecycle recovery remains backward-compatible with v4/v5 checkpoints.

## Migration from 0.3.x

This release intentionally removes intent support completely:

- no intent lane;
- no `intent-workflow` auto-detection or ledger handling;
- no `intentWorkflowChars` setting;
- no `lanes.intent` setting;
- no intent/workflow prompt files.

Replace `lanes.intent` with `lanes.audit` if you had a lane override, or remove the lane block entirely to use the defaults. Remove obsolete `intentWorkflowChars` and `maxOutputTokens`; unknown keys are rejected so stale configuration is visible rather than silently ignored.

Old prompt overrides such as `one-round-compaction-intent.md` and `one-round-compaction-workflow-*.md` are no longer read. Use `one-round-compaction-audit.md` instead.

A configuration or prompt-loading error now **cancels compaction** instead of returning control to Pi native compaction. This prevents a stale config from silently changing the compaction mechanism. Explicit `fallbackToNative: true` still applies only to runtime lane failures after valid configuration has loaded.

On the first new-format compaction, known v5 normal checkpoints and Pi native checkpoints are translated into bounded, neutral migration evidence. Unstructured older checkpoints, including cache-aware summaries, are retained as fallible historical evidence instead of being discarded because their headings differ. The removed intent-workflow feature is not reactivated. After a v6 checkpoint exists, `Work-State Audit` and `Execution State` carry forward, with relevant prior decisions shared between lanes.

Existing v4/v5/v6 user-message ledgers remain readable. New entries include available message and session IDs. Older records without those IDs remain valid, and the extension does not invent missing locators. No configuration change or transcript rewrite is required for these improvements.

## Development

```bash
npm run typecheck
npm test
```

The tests cover two-call concurrency/cancellation, audit/execution carry-forward, repeated obligation protection, deterministic merging, recent-context retention, preflight compaction, exact oversized user artifacts/fork provenance, progress output, streaming model calls, and configuration validation.

## License

MIT
