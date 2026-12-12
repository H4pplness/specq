# spec.md format

Template: `templates/spec.template.md`. `specq lint` enforces the rules marked (L).

Why the format is strict: the e2e tests are written **before** the code exists. So the spec must define everything a test touches: endpoints, payloads, status codes, routes, roles plus accessible names, and exact message texts. If the spec doesn't say it, the test writer has to guess, and the dev ends up fitting the guess.

## Frontmatter (L)
```yaml
---
id: T001-todo-create        # must match folder name
title: Create todo
status: draft               # draft → approved (user said yes)
depends_on: []              # e.g. [T000-auth]
---
```

## Sections (in order)
1. **Goal**: 1–3 sentences covering who, what and why, plus a `Done when:` line.
2. **Scope**: `In:` / `Out:` bullets. "Out" prevents scope creep in dev and QA.
3. **Requirements (EARS)** (L)
4. **API contract**: required if any AC is `@api` (L warns)
5. **UI contract**: required if any AC is `@ui` (L warns)
6. **Test data & preconditions**
7. **Acceptance criteria (Gherkin)** (L)
8. **Non-functional** (optional)
9. **Open questions**: must be empty or `- none` before approval (L)

## 3. Requirements: EARS
One line each: `- **REQ-001**: <EARS sentence>`. (L) Each must contain `SHALL`.

| Pattern | Template |
|---|---|
| Ubiquitous | THE SYSTEM SHALL <response> |
| Event | WHEN <trigger> THE SYSTEM SHALL <response> |
| State | WHILE <state> THE SYSTEM SHALL <response> |
| Unwanted | IF <condition> THEN THE SYSTEM SHALL <response> |
| Optional | WHERE <feature enabled> THE SYSTEM SHALL <response> |

Rules: one behavior per REQ. Observable from outside (HTTP or screen). Measurable ("within 2 s", "max 120 chars", never "fast" or "long"). No implementation details (no table or component names).

## 4. API contract
A table with one row per endpoint, then request/response examples for the non-trivial ones:

| Method | Path | Auth | Request body | Success | Errors |
|---|---|---|---|---|---|
| POST | /api/todos | user | `{ "title": string(1..120) }` | 201 `{ id, title, done:false, createdAt }` | 400 `{error:"TITLE_REQUIRED"}`, 401 |

Error bodies must be exact (codes or messages), because tests assert them.

## 5. UI contract (the locator contract)
Routes, then one table per screen. Tests locate elements **only** by what is written here, using `getByRole(role, { name })` or `getByLabel`. The dev must implement exactly these roles and names.

| Screen/route | Element | Role | Accessible name | Notes |
|---|---|---|---|---|
| /todos | New todo input | textbox | Todo title | label element |
| /todos | Add button | button | Add | disabled while submitting |
| /todos | Todo list | list | Todos | items = listitem |
| /todos | Error | alert | — | text: "Title is required" |

Also list exact user-visible texts (errors, empty states, toasts).

## 6. Test data & preconditions
Users or roles needed, and how to create them **through the API** (tests seed state through the API, never by clicking through the UI). Name `_support` helpers to reuse if they exist.

## 7. Acceptance criteria: Gherkin (L)
````markdown
### AC-001 @api @REQ-001 — Create todo returns 201 with body
```gherkin
Given I am authenticated as a user
When I POST /api/todos with title "Buy milk"
Then the response status is 201
And the body has title "Buy milk" and done false
```
````
Rules:
- (L) The header is `### AC-NNN @api|@ui @REQ-NNN[ @REQ-…] — title`. Use exactly one type tag and at least one REQ, and every REQ must exist.
- (L) Every REQ has at least one AC. A REQ that faces the user should have both an `@api` AC and a `@ui` AC.
- (L) **50/50**: the count of `@api` ACs and the count of `@ui` ACs are within `ratio_tolerance` (default 10%) of half each.
- One behavior per AC, 3–5 steps. Given = state (past tense, seeded through the API). When = one action. Then = an observable result.
- `@api` Then: status code, then body fields, then a side effect checked by a follow-up request.
- `@ui` Then: visible text or state through the UI contract names, and persistence after reload where the REQ implies it.
- Write declaratively: "When I add a todo titled X", not "click #btn-add". Mechanics belong in the tests.
- IDs are stable. Never renumber. Mark a dropped AC with `~~removed~~` in its title and keep the ID reserved.

## Granularity
About 4–12 ACs per spec. More than that means the spec should be split.
