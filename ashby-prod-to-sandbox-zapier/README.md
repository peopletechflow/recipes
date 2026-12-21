# Ashby Production to Sandbox Custom Fields Sync (Zapier)

Syncs active custom fields and dropdown `selectableValues` from Ashby Production to Ashby Sandbox on a weekday schedule using one Node.js 22 `Code by Zapier` step.

You do not need a GitHub account to use this code. Open [`sync.js`](./sync.js) and click **Copy raw file** to paste it straight into Zapier.

Built with appreciation for two platforms that make this easy: [Ashby](https://www.ashbyhq.com/), whose clear, well-documented Public API (OpenAPI 3.1.0, `2026-01-01`) exposes everything needed to keep environments aligned, and [Zapier](https://zapier.com/), whose `Code by Zapier`, Paths, and Claude Connector plugin make scheduling, running, and monitoring it straightforward.

Using Claude? Start with [`CLAUDE.md`](./CLAUDE.md): build and audit rules, full endpoint reference, security guardrails, and a ready-to-use prompt.

## Why this uses `Code by Zapier`

Custom field and department management live in Ashby's Public API rather than in the Ashby Zapier app or Claude plugin, which focus on day-to-day recruiting workflows. Running paginated reads, diffing, safety checks, and paced Sandbox writes in one `Code by Zapier` step keeps the Zap simple (zero loops), returns one flat result for Paths, and lets every call check Ashby's RPC-style `success` flag, since validation details arrive in an HTTP `200` envelope as `{"success": false, "errorInfo": {...}}`.

## Permissions per endpoint

| Endpoint | API permission | Ashby Admin UI | Key |
|---|---|---|---|
| `customField.list` | `hiringProcessMetadataRead` | Hiring Process -> Read | Production + Sandbox |
| `customField.create` | `hiringProcessMetadataWrite` | Hiring Process -> Write | Sandbox only |
| `customField.updateSelectableValues` | `hiringProcessMetadataWrite` | Hiring Process -> Write | Sandbox only |
| `department.list` (optional extension) | `organizationRead` | Organization -> Read | Production + Sandbox |
| `department.create` / `update` / `move` / `archive` / `restore` (optional extension) | `organizationWrite` | Organization -> Write | Sandbox only |

A key missing a module permission gets HTTP `403` with `missing_endpoint_permission`. There is no `customField.archive` endpoint, so the sync never removes fields.

## What `sync.js` handles

- Paginates `customField.list` past the 100-item limit via `nextCursor` (aborts cleanly if `MAX_PAGES = 20` is exceeded).
- Reads Production with `includeArchived: false` and Sandbox with `includeArchived: true` to catch archived name collisions before calling `customField.create`.
- Normalizes `Offer_Version`/`Offer` and `Opening_Version`/`Opening` when matching fields, and maps back to `Offer_Version`/`Opening_Version` on create.
- Preserves `isPrivate` (so private Production Offer fields never become non-private in Sandbox), `description`, `isDateOnlyField` (Date fields), `isRequired`, and `isEditableOnlyViaPublicApi` where supported.
- Skips creating `ValueSelect`/`MultiValueSelect` fields whose Production options are all archived.
- Merges dropdown options by normalized `value` first and `label` second, keeping existing Sandbox keys intact so test records stay linked.
- Asserts both `res.ok` and `data.success === true` on every Ashby call.
- Stops before writing anything if more than `MAX_VALUE_ARCHIVES` (default `50`) options would be archived.
- Writes sequentially to Sandbox with `200ms` pacing and returns flat JSON for `Paths by Zapier`.

## Step 1: Create two Ashby API keys

Create each key in its own Ashby environment under **Admin -> Integrations -> API Credentials -> + New**:

1. **Production (read-only):** grant **Hiring Process Read** (`hiringProcessMetadataRead`) only. Leave non-offer private fields off. If keys are ever swapped, Ashby's permission model rejects Production writes with HTTP `403`, a helpful safety net.
2. **Sandbox (write):** grant **Hiring Process Read** and **Hiring Process Write** (`hiringProcessMetadataWrite`).

Both environments call `https://api.ashbyhq.com` using Basic Auth (API key as username, empty password, `Content-Type: application/json`).

Store the keys in Zapier using one of two options (avoid typing plaintext Basic Auth into `Webhooks by Zapier` steps):

- **`API by Zapier` (beta, paid plans):** create two connections using `Static Headers (API key)` with header `Authorization: Basic <base64(api_key + ":")>` and `Domain filter: api.ashbyhq.com`, called via `@zapier/zapier-sdk`.
- **Private Zapier Developer Platform app (about 15 minutes):** workspace-private app with Basic Auth so keys live in encrypted Zapier Connections and can be rotated from one screen, then passed into the Code step's Input Data as `prodApiKey` and `sandboxApiKey`.

## Step 2: Build the main Zap (zero loops)

1. **Trigger: `Schedule by Zapier`**
   - Every weekday at 09:00 (`0 9 * * 1-5`), so someone is online if an alert fires.
2. **Action: `Code by Zapier` -> Run JavaScript (Node.js 22)**
   - Paid plans allow 30s on Pro/Team, 2m on Enterprise, up to 10m with Extended Runtimes, and a 6 MB I/O cap.
   - Map `prodApiKey` and `sandboxApiKey` in **Input Data** (or swap `ashbyPost` to use `API by Zapier`).
   - Paste the full contents of [`sync.js`](./sync.js). Keep `DRY_RUN = true` for Day 1.
3. **Action: `Paths by Zapier`** (placed directly after the Code step, with no Filter in front)
   - **Path A (Changes applied or dry-run diff):** `status` is `ok` and any create/update/stale count is greater than `0`.
     1. Post one numeric Slack summary (status, `dryRun`, creates, updates, options added/archived/reactivated, `archivedClashes`, `skippedEmptyDropdowns`, `staleFieldsCount`). Do not include field titles or option labels in a shared Slack channel.
     2. Ping your Healthchecks.io check URL.
     3. If `staleFieldsCount > 0`, POST `staleFieldsJson` to the Stale Fields Logger Zap webhook.
   - **Path B (Clean no-op):** `status` is `ok` and all counts are `0`.
     1. Ping your Healthchecks.io check URL.
     2. Skip Slack or post a short heartbeat.
   - **Path C (Stopped or failed):** `status` is `blocked_safety_limit`, `partial_error`, or `error`.
     1. Post a loud Slack alert with `status`, `reason`, and counts.
     2. Ping `<your-healthchecks-ping-url>/fail`.

## Step 3: Set up Healthchecks.io monitoring

Create a Healthchecks.io check using **Cron** mode (not a simple 1-day period, which false-alarms every weekend on a weekday-only Zap):

- **Schedule:** `0 9 * * 1-5` (in your Zap's timezone)
- **Grace period:** `2 hours`

## Step 4: Build the Stale Fields Logger Zap (one loop)

Field removal is a deliberate human decision (there is no `customField.archive` endpoint), so Sandbox-only fields are logged for a monthly manual cleanup in Ashby's Admin UI:

1. **Trigger:** `Webhooks by Zapier -> Catch Hook` receiving `staleFieldsJson`.
2. **Action:** `Looping by Zapier -> Create Loop From Line Items`.
3. **Action:** `Google Sheets -> Create Spreadsheet Row` with columns `run_date`, `object_type`, `title`, `field_type`, `sandbox_field_id`, `status`.

## Step 5: Three-day rollout

- **Day 1 (Dry run):** Keep `DRY_RUN = true`. Run manually, verify field counts across all pages, review `archivedClashes` and `skippedEmptyDropdowns`, and confirm zero writes hit Sandbox.
- **Day 2 (Live and idempotency):** Set `DRY_RUN = false`, run once, and spot-check private Offer fields, Date fields, and dropdowns in Sandbox. Run a second time immediately and confirm 0 creates and 0 updates. Test Path C once by setting `MAX_VALUE_ARCHIVES = 0` against a test dropdown change to confirm the Slack alert and `/fail` ping fire.
- **Day 3 (Schedule on):** Turn on the weekday schedule, watch the first unattended run, and assign an owner in Recruiting Ops or People Tech for quarterly key rotation and monthly stale-field cleanup.

## Using Claude with Zapier's Connector plugin

If you use Zapier's official plugin for Claude (`https://claude.com/marketplace/plugins/zapier-connector`), Claude can help update `sync.js` against Ashby's OpenAPI spec, wire or refactor the Zap around it, and inspect failed runs via `list_workflow_runs`, `check_workflow_run`, and `get_run_output`.

Two boundaries to keep:

- Never paste Ashby API keys into Claude chat. Configure credentials directly in Zapier's UI.
- Never move scheduled diff or write decisions into an LLM prompt. Keep the runtime execution strictly in JavaScript so editable ATS field names can never influence write behavior.

## Full Walkthrough & Troubleshooting

- **Article:** Read the full walkthrough on the [PeopleTech Flow blog](https://peopletechflow.io/blog/keeping-ashby-sandbox-in-sync-with-production).
- **Issues or edge cases:** Run into a snag while setting this up? Open a [GitHub issue](https://github.com/peopletechflow/recipes/issues) on this repository and we'll look into it.
