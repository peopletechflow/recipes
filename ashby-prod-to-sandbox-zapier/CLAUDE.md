# CLAUDE.md: Ashby Production to Sandbox Custom Fields Sync (Zapier)

This file gives Claude (Claude Code, Claude.ai Projects, or Claude with Zapier's Connector plugin) the context and rules it needs to build, audit, debug, or extend this recipe safely. Humans can read it as the engineering spec.

Files in this folder:

- [`sync.js`](./sync.js): the full sync script, pasted into one `Code by Zapier` step.
- [`README.md`](./README.md): step-by-step Zap setup for humans.
- `CLAUDE.md`: this file.

Built on two great platforms: [Ashby](https://www.ashbyhq.com/), whose well-documented Public API (OpenAPI 3.1.0) makes this kind of environment sync possible, and [Zapier](https://zapier.com/), whose `Code by Zapier`, Paths, and Connector plugin make it easy to run and monitor.

---

## 1. Purpose and architecture

**What it does.** Copies active custom fields and dropdown `selectableValues` from Ashby Production to Ashby Sandbox every weekday, so Sandbox stays a realistic place to test workflows, integrations, and reports.

**How it runs.**

```
Schedule by Zapier (0 9 * * 1-5)
  -> Code by Zapier (Node.js 22, sync.js: read, diff, safety checks, paced Sandbox writes)
  -> Paths by Zapier
       A: changes applied / dry-run diff -> Slack summary + Healthchecks.io ping (+ stale fields webhook)
       B: clean no-op                    -> Healthchecks.io ping
       C: blocked / failed               -> Slack alert + Healthchecks.io /fail ping
```

**Why one `Code by Zapier` step.** The sync needs paginated reads, an in-memory diff, a pre-write safety check, and sequential writes. Doing that in one deterministic JavaScript step keeps the Zap at zero loops, avoids flattened Webhook responses, lets every call check Ashby's `success` flag, and gives Paths one flat result object to branch on.

**Claude's role.** Claude helps at design and maintenance time, never inside the runtime write path:

- Build or refactor the Zap through Zapier's official Connector plugin (`https://claude.com/marketplace/plugins/zapier-connector`).
- Inspect runs with `list_workflow_runs`, `check_workflow_run`, and `get_run_output`.
- Debug failures, review dry-run counts, and extend `sync.js` (for example, to departments).
- Claude never reads ATS field titles or dropdown labels at runtime to decide what to create, update, or archive.

---

## 2. Non-negotiable security and safety rules

Follow every rule below. If a request conflicts with one, stop and explain the conflict instead of complying.

1. **Production key is read-only.** It gets `hiringProcessMetadataRead` only (plus `organizationRead` if extending to departments). Never give it write permissions and never send a write call with it. Leave **"Allow access to non-offer private fields?"** OFF.
2. **Only the Sandbox key writes.** It gets `hiringProcessMetadataRead` + `hiringProcessMetadataWrite` (plus `organizationRead` + `organizationWrite` if extending). Every `create`, `update*`, `move`, `archive`, or `restore` call must use the Sandbox key.
3. **Never hardcode, commit, print, or log API keys.** Store them in `API by Zapier` connections (Static Headers, `Authorization: Basic <base64(API_KEY + ":")>`, `Domain filter: api.ashbyhq.com`) or a private Zapier Developer Platform app with Basic Auth, mapped into Input Data as `prodApiKey` / `sandboxApiKey`. Never ask the user to paste a key into chat. Never include keys in error messages, Slack posts, or returned output.
4. **`DRY_RUN = true` by default.** Any time you write or modify code, ship it with `DRY_RUN = true`. Switching to `false` is a human decision made after reviewing dry-run counts.
5. **Circuit breaker before writes.** Keep the `MAX_VALUE_ARCHIVES` check (default `50`) so the run stops with `blocked_safety_limit` before any Sandbox write executes. Never move it after the writes or remove it.
6. **Preserve field metadata on create.** Always copy `isPrivate` so private Offer fields (returned by `customField.list` since Feb 23, 2026) stay private in Sandbox. Also copy `description`, `isDateOnlyField` (Date fields), `isRequired`, and `isEditableOnlyViaPublicApi` where the object type supports them.
7. **No LLM in the runtime decision path.** Field titles and option labels are editable by many people in Ashby, so they are untrusted text. Create/update/archive decisions stay in deterministic JavaScript. Do not add an AI step that reads them and decides writes.
8. **No automatic deletion or bulk archiving of fields.** Ashby's API has no `customField.archive` endpoint. Sandbox-only fields are returned as `staleFieldsJson` and logged for human review.
9. **Keep shared outputs numeric.** Slack summaries carry counts and status, not field titles or option labels.
10. **Never syncing partial data.** If pagination exceeds `MAX_PAGES` or any call fails the success check, abort the run with an error status.

---

## 3. Ashby Public API reference (OpenAPI 3.1.0, version `2026-01-01`)

### Basics

- **Base URL:** `https://api.ashbyhq.com` (same for Production and Sandbox; the API key decides the environment).
- **Auth:** HTTP Basic, API key as username, empty password: `Authorization: Basic <base64(API_KEY + ":")>`.
- **Headers:** `Content-Type: application/json`. All endpoints are `POST` with a JSON body.
- **Create keys:** **Admin -> Integrations -> API Credentials -> + New**, once per environment.

### Response envelope and status codes

Ashby uses an RPC-style API, a common and clean pattern:

- **HTTP `401` / `403`:** authentication or permission issues (for example `missing_endpoint_permission` when a key lacks a module permission).
- **HTTP `429`:** rate limit (general limit 1,000 requests/minute; respect `Retry-After`).
- **HTTP `200` with a JSON envelope:** both outcomes. Success is `{"success": true, "results": ...}`; validation or conflict details arrive as `{"success": false, "errorInfo": {...}}`.

Always check both: `res.ok && data.success === true`. `ashbyPost` in `sync.js` does this for every call.

### Permissions per endpoint

| Endpoint | API permission | Ashby Admin UI module |
|---|---|---|
| `customField.list` | `hiringProcessMetadataRead` | Hiring Process -> Read |
| `customField.create` | `hiringProcessMetadataWrite` | Hiring Process -> Write |
| `customField.updateSelectableValues` | `hiringProcessMetadataWrite` | Hiring Process -> Write |
| `department.list` | `organizationRead` | Organization -> Read |
| `department.create`, `.update`, `.move`, `.archive`, `.restore` | `organizationWrite` | Organization -> Write |

### `POST /customField.list`

- **Permission:** `hiringProcessMetadataRead`.
- **Body (all optional):** `cursor` (string/null), `syncToken` (string/null), `limit` (int 1-100, default and max 100), `includeArchived` (boolean/null).
- **Pagination:** loop while `moreDataAvailable` is true, passing `nextCursor` as `cursor`. `sync.js` caps at `MAX_PAGES = 20` (2,000 fields) and aborts beyond that.
- **Results:** `id`, `title`, `fieldType`, `objectType`, `isArchived`, `isPrivate`, `description`, `selectableValues` (`[{label, value, isArchived}]` for select types), `isDateOnlyField` (Date), and other metadata.
- Read Production with `includeArchived: false` and Sandbox with `includeArchived: true` to detect archived title collisions before creating.
- Since Feb 23, 2026, private Offer fields (`isPrivate: true`) are returned even with the non-offer private fields option OFF.

### `POST /customField.create`

- **Permission:** `hiringProcessMetadataWrite` (Sandbox key only).
- **Required:** `title`, `fieldType`, `objectType`.
- **Optional:** `description`, `selectableValues` (`[{label, value}]`), `isDateOnlyField` (Date only), `isExposableToCandidate`, `isPrivate`, `isEditableOnlyViaPublicApi` (Job, Job_Posting, Opening), `isRequired` (Job, Job_Posting, Opening, Offer, Talent_Project), `referenceIdentifier` (beta). The schema uses `additionalProperties: false`, so send only these keys.
- **`fieldType` enum (12, case-sensitive):** `Boolean`, `CompensationRange`, `Currency`, `Date`, `LongText`, `MultiValueSelect`, `Number`, `NumberRange`, `String`, `ValueSelect`, `Url`, `UUID`.
- **`objectType` enum (10):** `Application`, `Candidate`, `Job`, `Job_Posting`, `Employee`, `Talent_Project`, `Opening`, `Offer`, `Opening_Version`, `Offer_Version`.
- **Version mapping:** match `Offer`/`Offer_Version` and `Opening`/`Opening_Version` as the same object (`canonicalObjectType`), and create with `Offer_Version` / `Opening_Version` (`CREATE_OBJECT_TYPE_MAP`).
- **Select fields:** `selectableValues` is required for `ValueSelect` / `MultiValueSelect` (min 1 item, max 2048 UTF-8 bytes). Send only active Production options. If a field has 0 active options, skip creation and count it in `skippedEmptyDropdowns`.

### `POST /customField.updateSelectableValues`

- **Permission:** `hiringProcessMetadataWrite` (Sandbox key only).
- **Required:** `selectableValues` (`[{label, value, isArchived?}]`) and `customFieldId` (UUID). The ID field is **`customFieldId`, not `id`**. (`referenceIdentifier` is a beta alternative.)
- **Merge behavior (by `value`):** new values are added; matching values get their `label` and `isArchived` updated (`isArchived` defaults to `false`); existing values omitted from the list are archived. Metadata such as substitution tokens is preserved.
- `diffSelectableValues` matches on normalized `value` first and `label` second, keeps existing Sandbox values (so test records stay linked), and sends the full merged list.

### Departments (blueprint for extending the sync)

Not used by `sync.js` today. If you extend it, apply the same rules: read Production, write Sandbox only, dry run first, circuit breaker before writes.

- **`POST /department.list`** (`organizationRead`): `includeArchived` (boolean/null), `cursor`, `limit` (max 100), `syncToken`. Paginates via `moreDataAvailable` / `nextCursor`. Items include `id`, `name`, `externalName`, `isArchived`, `parentId`, `createdAt`, `updatedAt`, `extraData`.
- **`POST /department.create`** (`organizationWrite`): required `name`; optional `externalName` (preserve it so Sandbox job boards match), `parentId` (UUID/null), `extraData` (string map, under 1 KB). Create parents before children and map Production parent IDs to Sandbox IDs.
- **`POST /department.update`**, **`POST /department.move`**, **`POST /department.restore`** (`organizationWrite`): identify the department with `departmentId`. Check the exact optional fields in the live OpenAPI spec before implementing.
- **`POST /department.archive`** (`organizationWrite`): required `departmentId` (UUID), **not `id`**. Treat archiving like value archives: count first, put it behind a circuit breaker, and prefer logging for human review.

### Endpoint that does not exist

- **`customField.archive` does not exist** in Ashby's Public API. Do not invent it. Stale Sandbox fields go to the Stale Fields Logger for manual cleanup in Ashby's Admin UI.

---

## 4. Zapier runtime and workflow constraints

- **`Code by Zapier`:** Node.js 22 on AWS Lambda; `fetch` is built in and `@zapier/zapier-sdk` is pre-installed. No other npm packages.
- **Limits:** 6 MB total I/O (code + input + output). Runtime: 30s on Professional/Team, 2 min on Enterprise, up to 10 min with Extended Runtimes on paid plans. Writes are paced at `WRITE_DELAY_MS = 200`, so budget runtime for large first syncs.
- **Output:** return a flat object (strings/numbers) so `Paths by Zapier` can branch on `status` (`ok`, `blocked_safety_limit`, `partial_error`, `error`) and counts. Lists go out as JSON strings (for example `staleFieldsJson`).
- **Looping rules (Classic Zaps):** max one `Looping by Zapier` step per Zap, never on multiple paths, and steps after a loop run once per item (or zero times for an empty list). That is why the main Zap has zero loops and stale-field logging lives in a separate child Zap triggered by a webhook.
- **Monitoring, three layers:**
  1. Zapier error notifications for step failures.
  2. Slack summary on Path A, loud alert on Path C (optional heartbeat on Path B).
  3. Healthchecks.io in Cron mode, schedule `0 9 * * 1-5` in the Zap's timezone, 2-hour grace, success ping on Paths A/B and `/fail` ping on Path C.

---

## 5. Working rules for Claude in this folder

- Keep `sync.js` a single self-contained file that pastes straight into `Code by Zapier`.
- After any edit, run `node --input-type=module --check < sync.js` and keep `DRY_RUN = true`.
- Use exact Ashby parameter names from section 3. When unsure, check the live OpenAPI spec rather than guessing.
- Keep the tone of comments and docs factual and appreciative toward Ashby and Zapier.
- Return a short change summary: what changed, which endpoints and permissions are affected, and how to verify with a dry run.

---

## 6. Ready-to-use prompt

Copy this into Claude with Zapier's Connector plugin enabled (or into a Claude Project with this folder attached):

```text
You are helping me run the Ashby Production to Sandbox custom fields sync from
https://github.com/peopletechflow/recipes/tree/main/ashby-prod-to-sandbox-zapier

Read CLAUDE.md, README.md and sync.js from that folder first, and follow every
rule in CLAUDE.md section 2. In particular:
- Never ask me for API keys or put them in chat, code, logs, or Slack. I configure
  credentials in Zapier myself (API by Zapier connections or a private app).
- Production key is read-only. Only the Sandbox key may write.
- Keep DRY_RUN = true and the MAX_VALUE_ARCHIVES circuit breaker before any write.
- No LLM step in the runtime path; all write decisions stay in sync.js.

Task (pick one):
[A] Build: create the main Zap step by step: Schedule by Zapier (weekdays 09:00),
    Code by Zapier (Node.js 22) with sync.js and Input Data prodApiKey/sandboxApiKey,
    then Paths A/B/C with Slack and Healthchecks.io as described in README.md.
    Then build the separate Stale Fields Logger Zap (Catch Hook -> one loop ->
    Google Sheets row). Pause and show me each step before turning anything on.
[B] Verify a dry run: use list_workflow_runs, check_workflow_run and get_run_output
    on the latest run. Report status, dryRun, page counts, creates, updates,
    options added/archived/reactivated, archivedClashes, skippedEmptyDropdowns and
    staleFieldsCount. Flag anything that looks wrong before I set DRY_RUN = false.
[C] Debug: find the latest failed run, show the status and reason, map it to the
    endpoint and permission in CLAUDE.md section 3, and propose the smallest fix.
[D] Extend to departments: add department.list (read, both environments) and
    department.create / department.update / department.move (Sandbox only) using
    departmentId, preserving externalName and parent order, behind its own dry run
    and circuit breaker. Do not auto-archive departments; log them for review.
    List the extra key permissions I need (organizationRead on Production;
    organizationRead + organizationWrite on Sandbox).

For any code change: give me the full updated sync.js, confirm it passes
node --input-type=module --check, and summarise changed endpoints and permissions.
```
