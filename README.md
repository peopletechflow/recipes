# PeopleTech Flow Recipes

Practical People Tech, HR Tech, and RecOps automation recipes from [PeopleTech Flow](https://peopletechflow.io/).

Every file in this repository is public. You do not need a GitHub account to browse, read, or copy any script. Open any file and click the **Copy raw file** icon in the top right of the code view.

## Recipes

| Folder | What it does | Stack |
|---|---|---|
| [`ashby-prod-to-sandbox-zapier`](./ashby-prod-to-sandbox-zapier) | Syncs Ashby custom fields and dropdown `selectableValues` from Production to Sandbox on a weekday schedule with safety checks and monitoring. | Ashby API (`2026-01-01`), Zapier (Node.js 22 `Code by Zapier`), Slack, Healthchecks.io, Google Sheets |

Each recipe folder contains `sync.js` (or the main script), a setup `README.md`, and a `CLAUDE.md` with build rules, the API reference, and a ready-to-use prompt for Claude.

## License

MIT. See [`LICENSE`](./LICENSE).
