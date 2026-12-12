# Brainstorm procedure

Synthesized from superpowers/brainstorming (hard gate, read the project before asking, builder check), gstack/office-hours (premise challenge, alternatives, success line) and gstack/plan-eng-review (edge cases, "boring tech", smallest clear change).

HARD GATE: no production code, scaffolding or tests in this phase. The only output is spec.md files.

## 1. Fit check
specq is for changes that have **observable behavior** through the API and/or the UI. A refactor, config change, docs change or pure library work has no e2e surface. For those, tell the user in one line and work normally.

## Persistence (survive interruption)
- Run `specq new <id> "<title>"` **as soon as the feature has a name**, before asking any questions. It creates `spec.md` and `brainstorm.md`.
- After **every** user reply, update `brainstorm.md`: answers, decisions, and the questions still Pending. Conversation memory can be lost. This file is what survives.
- When `specq resume` lists a DRAFT: read its `brainstorm.md`, tell the user in one line where you left off, and ask only the Pending questions.

## 2. Read before asking
Before the first question, learn: the stack, routing (UI routes plus API prefix), the auth model, the data model for the touched entities, existing UI components and patterns, existing e2e and `_support` helpers, and earlier specs in `.specq/tasks/`.
Never ask something the code can answer.

## 3. Premise check
- Restate the problem in 1–2 sentences: who, what pain, what outcome.
- If the request is shaped like a solution ("add a button that…"), name the underlying need and check that the proposed solution serves it. Don't argue. Raise it once and move on.
- Write a **Done when** line: what the user can observably do afterwards.

## 4. Questions
- Ask only what would change the build or the tests.
- Ask in one message: at most 5 numbered questions, each with a **recommended default**. The user can reply "defaults ok".
- Ask dependent follow-ups in the next round, not up front.
- Write questions in full sentences. The terse style doesn't apply here.

## 5. Approaches (only when a real choice exists)
Offer 2–3 options in 2–3 lines each: tradeoff, risk, effort. Recommend one. Prefer boring tech and the smallest clear change that fits existing patterns.

## 6. Edge-case sweep (this produces the ACs)
For every REQ, go through this list and keep what applies:
- Input: empty, whitespace, min/max length, invalid format, unicode, duplicates.
- Auth: unauthenticated (401), unauthorized or other user's resource (403/404).
- Resource: not found, conflict, stale update, deleted meanwhile.
- Lists: empty state, pagination boundaries, sort/filter combinations.
- UI states: loading, empty, error message text, disabled while submitting, double submit.
- Persistence: the change survives a reload and shows up in other views.
- Accessibility: every interactive element has a role and an accessible name (these feed the UI contract).

## 7. Draft the spec
Fill `spec.md` (created earlier by `specq new`) per `spec-format.md`, then run `specq lint <id>` until it is clean.
**Builder check** (specs with more than 8 ACs): dispatch a new subagent with this prompt: "Read <spec path>. As someone who must write e2e tests and implement this without asking anyone, list every question you cannot answer from the spec. Return ≤10 bullets or NONE." Settle each answer in the spec. Ask the user only those questions that need their decision.

## 8. Approval
Show the user:
- The spec path.
- The REQ list, one line each.
- An AC table: `AC | type | REQ | title`, plus the api/ui count.
- Any defaults you assumed.

Ask: "Approve to enqueue?" Only an explicit yes counts. Then set `status: approved` and run `specq add <id>`.
