# E2E rules (Playwright, API + UI)

Sources: playwright.dev/docs/best-practices, playwright.dev/docs/api-testing, Gherkin reference. `specq check` enforces the items marked (C).

## Layout
```
e2e/
  _support/            shared fixtures, API client, data factories, auth setup (locked)
  <task-id>/api/*.spec.ts
  <task-id>/ui/*.spec.ts
```
Reuse `_support` before writing new helpers. If you add a helper, keep it generic. Never put task assertions in `_support`.

## Traceability (C)
```ts
test('[AC-003] Empty title shows error', { tag: ['@ui', '@REQ-002'] }, async ({ page }) => { ... });
```
- (C) Every test title starts with `[AC-NNN]` taken from the spec, and its `tag` has exactly one of `@api`/`@ui`, matching the AC's type.
- (C) Every AC in the spec has at least one test. No test references an AC that doesn't exist.
- (C) The @api test count and the @ui test count are within `ratio_tolerance` of 50/50.
- Inside the test, mark the phases with comments copied from the spec: `// Given …`, `// When …`, `// Then …`.
- Scenario Outline → loop over a data array and generate one test per row, all with the same `[AC-NNN]` plus a suffix (e.g. ` (max length)`).

## Forbidden in locked suites (C)
`test.only`, `test.skip`, `test.fixme`, `describe.only/skip`, `page.waitForTimeout`, `expect(true)`, an assertion inside an `if`, `try/catch` that swallows a failure, CSS/XPath locators for elements the UI contract names, and assertions on implementation (CSS classes, component state, direct DB reads).

## API tests (`@api`)
- Use the `request` fixture, which respects `baseURL` and `extraHTTPHeaders` from the config. For per-role auth, use `playwright.request.newContext({ storageState | extraHTTPHeaders })` and `dispose()` it afterwards.
- Assert in this order: **status → body shape/values → side effect** (check the side effect with a follow-up GET, not a DB query).
  ```ts
  const res = await request.post('/api/todos', { data: { title } });
  expect(res.status()).toBe(201);
  const body = await res.json();
  expect(body).toMatchObject({ title, done: false });
  const list = await (await request.get('/api/todos')).json();
  expect(list).toContainEqual(expect.objectContaining({ id: body.id }));
  ```
- Cover every error row in the API contract: 400 bodies, 401 without auth, 403/404 on another user's resource, 409 on conflict.
- Use unique data per test (`crypto.randomUUID()` or a timestamp suffix) so tests can run in parallel. Clean up through the API in `afterEach` when a delete endpoint exists.

## UI tests (`@ui`)
- Locator priority: `getByRole(role, { name })` → `getByLabel` → `getByPlaceholder` → `getByText` → `getByTestId`. Take names **verbatim from the UI contract**.
- Narrow with chaining or filters: `page.getByRole('listitem').filter({ hasText: title })`.
- Use web-first assertions only: `await expect(locator).toBeVisible()` / `toHaveText` / `toHaveURL` / `toBeDisabled`. Never write `expect(await locator.isVisible()).toBe(true)`.
- **Seed through the API, act through the UI**: create preconditions with `page.request` or `request` (it shares cookies with `page.request`), then do only the When step in the browser.
- Auth: use a setup project that logs in once and saves `storageState`. Don't log in through the UI in every test, unless the AC is about login.
- These are full-stack tests: **never mock your own backend**. Stub only third-party services with `page.route`.
- Assert what the user sees. When the REQ implies persistence, `page.reload()` and assert again.
- Use `expect.soft` for secondary checks inside one AC (for example several fields of a card).

## Isolation & stability
- Each test runs alone, in any order, in parallel. No shared mutable state and no test-order dependency.
- Make assertions independent of time and sort order (unless the AC is about sort order).
- Rely on Playwright's auto-waiting. Don't add sleeps or longer global timeouts.
- Run traces `on-first-retry` in CI. Use `--trace on` locally only for debugging.

## Red verification (before lock)
Every test must fail before implementation, for the **expected reason**. Write the reason in the report: `AC-001 → 404 on POST /api/todos`, `AC-004 → role=button name=Add not found`. A syntax or import error is a test bug, not "red". A test that passes before implementation needs a justification (behavior that already exists) or must be rewritten.
