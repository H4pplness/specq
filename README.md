# specq

**English** · [Tiếng Việt](README.vi.md)

A Claude Code skill for building features with a **spec → queue → locked e2e → dev → QA** pipeline. The agent brainstorms with you, writes a structured spec, and then works through a task queue on its own. E2E tests are written **before** the code and then **locked**, so the agent can't bend the tests to make them pass. A task closes only after an independent QA subagent has checked it again by hand.

```
You: "build feature X"
  │
  ▼ Phase 1: interactive
Brainstorm → spec.md (EARS + Gherkin + API/UI contract) → you approve → queue
  │
  ▼ Phase 2: autonomous, until the queue is empty
┌─ E2E Writer subagent writes Playwright tests (50% API / 50% UI)
│    tests must FAIL for the right reason → lock (sha256 + hook)
│  Main agent implements → task e2e green → full e2e suite green
│  Fresh QA subagent operates the real browser/API by hand + reviews the diff
│    PASS → close task │ FAIL → fix (max 3 rounds) → blocked
└─ next task
```

## Key features
- **A spec format that lets tests be written before code.** Requirements use EARS (`WHEN … THE SYSTEM SHALL …`). Acceptance criteria use Gherkin, each tagged `@api` or `@ui`. The spec also includes an *API contract* (endpoints, payloads, status codes, errors) and a *UI contract* (each element's role and accessible name, exact message texts).
- **Tests are really locked.** A `PreToolUse` hook blocks any edit to a locked test file, including edits through the shell (`sed -i`, `>`, `Set-Content`, `git checkout`…). Every test run also re-checks sha256 hashes, so a modified, added or deleted file is caught. A wrong test goes through the *TEST_DISPUTE* flow; the developer agent never fixes a test itself.
- **50/50 API/UI ratio** and test ↔ acceptance-criterion traceability are checked automatically by the CLI. Tests can't use `skip`/`only`, `waitForTimeout` or conditional assertions.
- **No "done" without evidence.** A task can move to QA only when the full e2e suite is green on the *exact* current code (a git fingerprint). It can close only when QA reports PASS and the code hasn't changed since QA started.
- **Resumable after interruption.** `specq resume` shows which step the unfinished task is at and what to do next. Brainstorm notes and per-step checkpoints are saved to files. A per-session lease stops two Claude sessions from working the same queue.
- **Token-efficient.** Test logs go to files and the CLI prints only a summary. Subagents receive file paths instead of file contents, and return a fixed report of at most 15 lines.

## Installation

**Option 1: Claude Code plugin (recommended, the lock hook is enabled automatically)**
```
/plugin marketplace add H4pplness/specq
/plugin install specq@specq
```

**Option 2: npx skills**
```bash
npx skills add H4pplness/specq -a claude-code -g
```
With this option, enable the hook yourself by merging [`skills/specq/hooks/settings.example.json`](skills/specq/hooks/settings.example.json) into your project's `.claude/settings.json`.

**Option 3: Manual copy**
```bash
git clone https://github.com/H4pplness/specq
cp -r specq/skills/specq ~/.claude/skills/specq
```
Enable the hook the same way as option 2.

**Requirements:** Node ≥ 18, git, and Playwright in the target project. The agent asks before installing Playwright.

## Usage
In your project, just tell Claude:
```
Build a feature that lets users create todos
```
or run `/specq`. The agent will:
1. Create `.specq/` and configure the test command and app URLs (first run only).
2. Read the code, ask at most 5 questions (each with a suggested default), then write the spec and ask you to approve it.
3. After you approve, work through the whole queue. It stops to ask only when the spec is ambiguous or an action is risky (deleting data, push, deploy…).

Interrupted? Reopen Claude and say *"continue the queue"*. The agent runs `specq resume` and picks up exactly where it left off.

## Layout in the target project
```
.specq/
  config.json            test_cmd, start_cmd, base_url, api_base_url, ratio_tolerance, max_qa_rounds…
  queue.json             task order and status
  locks.json             sha256 of locked files
  tasks/<id>/
    spec.md              approved spec
    brainstorm.md        brainstorm notes
    log.md               transitions, checkpoints, rulings, disputes
    qa-report.r<N>.md    QA report per round
e2e/
  _support/              shared fixtures and helpers (locked)
  <id>/api/*.spec.ts
  <id>/ui/*.spec.ts
```

## CLI
The agent calls this CLI; you can also use it directly: `node <skill>/scripts/specq.mjs <cmd>`

| Command | What it does |
|---|---|
| `init` | Create `.specq/` |
| `resume` | State summary and the next action |
| `new <id> "<title>"` | Scaffold spec.md and brainstorm.md |
| `lint <id>` | Validate the spec (EARS, Gherkin, 50/50, contracts) |
| `add <id>` | Enqueue (requires a clean lint and `status: approved`) |
| `next` / `list` | Next task / all tasks |
| `set <id> <status>` | Change status (with gate checks) |
| `step <id> <checkpoint>` | Record a subagent dispatch/report checkpoint |
| `check <id>` | Check test ↔ AC traceability, ratio, forbidden patterns |
| `lock` / `unlock` / `verify-lock` | Lock, unlock (with a reason), verify tests |
| `run <id\|all> [--expect-red]` | Run tests, print a summary, write the full log to a file |
| `claim` / `release` | Queue lease |

## Repository layout
```
.claude-plugin/          plugin.json, marketplace.json
hooks/hooks.json         lock hook (enabled automatically when installed as a plugin)
skills/specq/
  SKILL.md               orchestrator: iron laws, phases, state machine
  agents/                prompts for the E2E Writer and QA Verifier subagents
  references/            brainstorm, spec format, e2e rules, output discipline
  templates/             spec.md, brainstorm.md
  scripts/specq.mjs      CLI (zero dependencies)
  hooks/                 guard-locked-tests.mjs, settings.example.json
```

## Credits
The design combines ideas from:
- [obra/superpowers](https://github.com/obra/superpowers): a hard gate at brainstorming, a fresh subagent per task, a ledger, verification-before-completion.
- [garrytan/gstack](https://github.com/garrytan/gstack): role separation, QA in a real browser, never weakening tests.
- [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman): concise output discipline.
- [Kiro specs (EARS)](https://kiro.dev/docs/specs/), [Gherkin](https://cucumber.io/docs/gherkin/reference/), [Playwright best practices](https://playwright.dev/docs/best-practices).
