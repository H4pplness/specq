---
name: specq
description: Spec-driven, test-locked feature development pipeline for web apps (API + UI). Use whenever the user asks to build, implement, add or develop a feature (one or several), says "phát triển tính năng", "làm tính năng", "thêm chức năng", "chạy queue", "tiếp tục queue", "/specq", or wants spec-first / e2e-first development. Flow - brainstorm with user, write spec.md (EARS + Gherkin), enqueue, a subagent writes Playwright e2e tests (50% API / 50% UI), tests get locked, main agent implements, e2e must pass, an independent QA subagent verifies by hand, then the task closes and the next one starts. Resumable after interruption.
---

# specq — spec → queue → locked e2e → dev → QA

`SKILL_DIR` = the base directory shown when this skill loaded.
`specq` below = `node "<SKILL_DIR>/scripts/specq.mjs"` run from the target project root.
State lives in `<project>/.specq/`. The CLI is the source of truth, not conversation memory.

Roles:
- **You (main agent)**: orchestrator in all phases, and the developer in phase 2.2.
- **E2E Writer**: a new subagent each time, prompt from `agents/e2e-writer.md`.
- **QA Verifier**: a new subagent each round, prompt from `agents/qa-verifier.md`.

Before anything else, read `references/terse.md` and apply it for the whole session.

## Resume protocol (always first)
Run `specq resume` at the start of every invocation, after compaction, and whenever you are unsure where you are. It prints the lease status, the active task (status, checkpoint, BASE, uncommitted files, last runs, QA round, whether the app is up), any unfinished brainstorm drafts, and a `NEXT` line. Do the `NEXT` action.
- `LEASE_HELD` (exit 4): another session may be working the queue. Stop and ask the user. Use `specq claim --force` only if they confirm no other session is running.
- Checkpoints let you resume a phase exactly: `writer_dispatched` with no report means the writer died, so dispatch a new one in the same MODE that continues the partial files. `qa_dispatched` with no report means QA died, so dispatch a new QA for the same round.
- In the dev phase, uncommitted files listed by `resume` are your own in-progress work. Read them before continuing. Don't redo or revert them.

## Iron laws
1. **No enqueue without a spec the user approved.** Phase 1 is the only interactive phase.
2. **No production code before the task is `locked`.**
3. **The developer never edits locked files** (`e2e/<id>/**`, `e2e/_support/**`, `playwright.config.*`). If a test is wrong, use the TEST_DISPUTE flow. Never "fix" a test yourself.
4. **Tests are never weakened**: no skip/only/fixme, no loosened assertions, no deleted cases, no timeouts raised to hide slowness.
5. **No `done` without fresh evidence.** The CLI enforces this. `set qa` and `step qa_dispatched` require a green `run all` for the exact current code (git fingerprint). `set done` requires a PASS report for the current round, and no code change since QA was dispatched.

## Phase 0 — Setup (once per project)
1. `specq init` creates `.specq/config.json`. Fill in `test_cmd`, `start_cmd`, `base_url`, `api_base_url` from package.json and the README. Ask only for what you can't detect. The evidence gates need git: if `init` warns there is no repo, ask the user to `git init` and make a first commit.
2. If Playwright is missing, ask before installing: `npm i -D @playwright/test && npx playwright install chromium`. Make sure `playwright.config` has `use.baseURL`, a `webServer` (or document that the app must be started), and `fullyParallel: true`.
3. Installed as a plugin (`SKILL_DIR` is inside a plugins folder)? The guard hook is already active, so skip this step. Otherwise, if `.claude/settings.json` has no specq guard hook, tell the user once how to enable it: merge `<SKILL_DIR>/hooks/settings.example.json` into `<project>/.claude/settings.json`, replacing the path with the real `<SKILL_DIR>`. The hook blocks edits to locked files, and `specq run` also checks lock hashes as a second layer. Don't edit settings yourself.
4. Ask once: commit locally after each task finishes? Store the answer in `auto_commit`. Never push.

## Phase 1 — Brainstorm → spec (interactive)
Follow `references/brainstorm.md` and write each spec to `references/spec-format.md`.
- As soon as the feature has a name, run `specq new <id> "<title>"` (id: `T001-short-slug`). It creates `spec.md` and `brainstorm.md`. Update `brainstorm.md` after every user reply, so an interruption loses nothing.
- One spec per feature. Split anything with more than about 12 ACs or more than a day of work into several specs, linked with `depends_on`.
- Gate: `specq lint <id>` passes → show the user a compact summary (the REQ list plus an AC table) → the user explicitly approves → set `status: approved` in the frontmatter → `specq add <id>`.
- After enqueueing, go straight to Phase 2 unless the user said to only queue.

## Phase 2 — Queue loop (autonomous)
```
queued → writing_e2e → locked → dev → qa → done
                ↑          ↑      ↑     │
                └ dispute ─┴──────┴─ fail (≤ max_qa_rounds) ─→ blocked
```
Loop: `specq next` returns `<id> <status>` or `QUEUE_EMPTY` (which also releases the lease). After each phase change, give one status line (e.g. `T001 → locked · api 6 / ui 6 · red ok`).

### 2.1 writing_e2e
1. `specq set <id> writing_e2e`. This records BASE (git HEAD) and MODE=write, and warns if the working tree is dirty.
2. `specq step <id> writer_dispatched`, then dispatch the E2E Writer: Agent tool, `general-purpose`, prompt = `agents/e2e-writer.md` with placeholders filled. Pass file paths, not file contents.
3. When it reports, run `specq step <id> writer_reported --note "<STATUS>"`. If the status is `RED_OK`, check its work yourself. Don't trust the report:
   - `specq check <id>` passes (AC traceability, 50/50 ratio, no forbidden patterns).
   - `specq run <id> --expect-red`: every test fails, and each fails for the expected reason (404, element missing, wrong text). A compile or import error is a writer bug, so send it back. The CLI records this red run, tied to a hash of the test files.
   - A test that passes before any dev work is either a tautology or a behavior that already exists. Keep it only if the writer justified it. Log a Ruling either way.
4. `specq lock <id>`. For MODE=write, it refuses unless a full red run matches the current test files.

`STATUS: SPEC_GAP` from the writer means the spec is ambiguous. Fix it if the answer can be derived from the code or other specs (log a Ruling). If not, `specq set <id> blocked --note "<question>"` and move on to the next task.

### 2.2 dev (you)
1. `specq set <id> dev`. Read the spec and the test files (read-only). BASE is already recorded.
2. Implement the smallest change that satisfies the ACs. Match the spec's **API contract** and **UI contract** (roles, accessible names, exact message texts) exactly. Follow the project's existing patterns.
3. Iterate with `specq run <id>`. Read only the failing test summaries. When green, run `specq run all` (regression across every locked suite), plus the project's unit tests and lint if they exist. Any code change after that makes the evidence stale, so you'll need `run all` again.
4. Never special-case tests: no `NODE_ENV==='test'` branches, no hardcoded fixture values, no endpoints that exist only for tests. QA looks for this.

**TEST_DISPUTE.** Use this only when a locked test contradicts the spec or is broken (wrong selector versus the UI contract, a race inside the test). A test that is merely inconvenient doesn't count.
1. `specq log <id> "DISPUTE: AC-xxx — spec says <quote> — test does <quote>"`
2. `specq unlock <id> --kind dispute --reason "<one line>"`, then `specq set <id> writing_e2e`
3. `specq step <id> writer_dispatched`, then dispatch the E2E Writer with MODE=dispute and DISPUTE=<log line>. It decides: it either fixes the test or rejects the dispute.
4. `specq check` → `specq lock` → `specq set <id> dev`. After `max_disputes` disputes, mark the task blocked and ask the user.

If you find that the spec itself is wrong, mark the task `blocked` with the question, continue the queue, and batch all such questions to the user at the end.

### 2.3 qa
1. `specq set <id> qa`. The CLI refuses unless `run all` is green for the current code, and it prints the ROUND, BASE and report path. Start the app with `start_cmd` if it isn't running.
2. `specq step <id> qa_dispatched`. This rechecks the evidence and fingerprints the code under QA. Then dispatch a **new** QA Verifier (prompt = `agents/qa-verifier.md`) with the TASK_ID, ROUND, BASE, base URLs and spec path. Never reuse an earlier QA agent, and never tell it what you think is fixed. Don't change code while QA runs.
3. When it reports: `specq step <id> qa_reported`. Then read the verdict in `.specq/tasks/<id>/qa-report.r<ROUND>.md`:
   - **PASS** → `specq set <id> done`. If `auto_commit` is on, commit `feat(<id>): <title>`. Then go to `specq next`.
   - **FAIL** → `specq set <id> dev --note "QA round N: <ids>"`, fix every blocking finding, `run all`, then `set qa` again (next round). The CLI refuses another round after `max_qa_rounds` → `specq set <id> blocked`.
   - **Coverage gap** (QA found a behavior that the spec requires but no test checks): after fixing it, run the amend flow with `--kind gap` and MODE=gap. The writer may only ADD tests.

### Close
When the queue is empty, report: a table of task, status, api/ui tests, QA rounds, and blocked reason (at most 15 lines), followed by the batched open questions.

## When to stop and ask the user
- `LEASE_HELD`.
- A spec ambiguity that changes behavior and can't be resolved from the code.
- Destructive or irreversible actions (dropping or migrating shared data, deleting files outside the task), security-sensitive changes, external side effects (push, deploy, publish, paid APIs), or new infrastructure (a new DB or service).

For everything else: decide, `specq log <id> "Ruling: <decision> — <why> — <cost if wrong>"`, and continue.

## Subagent report contract
Every subagent ends with exactly this block (≤ 15 lines). Relay only what matters to the user.
```
STATUS: <enum from its template>
FILES: <paths changed/created>
RESULT: <≤5 lines>
ISSUES: <none | list>
```

## Token discipline (the real savings)
- Run tests only through `specq run`. It writes the full log to a file and prints a short summary. Never dump raw runner output.
- When something fails, read only that test's section of the log. Use Grep, then a ranged Read.
- Subagents get paths, not pasted files. Their reports stay inside the contract above.
- Don't re-read files already in context. Don't narrate between routine tool calls.
