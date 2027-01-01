<p align="center">
  <img src="site/img/logo.svg" width="120" height="120" alt="WMMA logo">
</p>

<h1 align="center">WMMA — Where My Money At</h1>

<p align="center">
  <b>Self-hosted finance for your household and every business you run.</b><br>
  Budgets with rollover, a P&amp;L for each business, cash-flow and net-worth reports, swipe-to-categorize, and AI access over MCP.
  Imports from YNAB, QFX/OFX, CSV, SimpleFIN and REI Hub. Plain-text <a href="https://hledger.org">hledger</a> journals are the source of truth, and it runs in one Docker container on your tailnet.
</p>

<p align="center">
  <a href="https://spuder.github.io/WMMA/"><img alt="Website: spuder.github.io/WMMA" src="https://img.shields.io/badge/website-spuder.github.io%2FWMMA-1f7a5a?style=for-the-badge&logo=githubpages&logoColor=white&labelColor=555"></a>
  <a href="#run-with-docker-compose"><img alt="Self-host: compose.yaml" src="https://img.shields.io/badge/self--host-compose.yaml-3b74c4?style=for-the-badge&logo=tailscale&logoColor=white&labelColor=555"></a>
  <a href="#ai-access-mcp"><img alt="AI: MCP" src="https://img.shields.io/badge/AI-MCP-7b5cc4?style=for-the-badge&logo=modelcontextprotocol&logoColor=white&labelColor=555"></a>
  <a href="https://github.com/spuder/WMMA/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/spuder/WMMA/ci.yml?branch=main&style=for-the-badge&label=ci&logo=githubactions&logoColor=white&labelColor=555"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-c98a12?style=for-the-badge&labelColor=555"></a>
</p>

<p align="center">
  <a href="https://spuder.github.io/WMMA/">Website</a> ·
  <a href="#run-with-docker-compose">Self-hosting</a> ·
  <a href="#importing-from-ynab">Import from YNAB</a> ·
  <a href="#web-ui">Web UI</a> ·
  <a href="#ai-access-mcp">AI (MCP)</a> ·
  <a href="#rest-api-apiv1">REST API</a> ·
  <a href="SPEC.md">Spec</a>
</p>

See [SPEC.md](SPEC.md) for the full design and milestones.

## Status

- **M1 skeleton:** Bun/TypeScript service, `Money` module, journal writer, Tailscale identity auth, hledger-web (read-only, localhost), Docker image (published to `ghcr.io/spuder/wmma`) and Compose file.
- **M2 YNAB import:** API and register-CSV importers. Re-running adds nothing; the result reports per-account balances against YNAB.
- **M7 web UI:** mobile-first app (dashboard, swipe review, activity, reports, accounts, imports, settings) served by the same binary.
- **M6 REST API + MCP:** transaction search/edit/split, mappings with regeneration, cash-flow / spending / net-worth reports, settings (Jev key stored encrypted), and an MCP server with 9 read and 9 write tools.
- **M5 entities, budgets, transfers, assets, REI Hub:** tax-form category templates per entity, archive with history kept, budgets with rollover, inter-entity transfers via due-to/due-from, asset valuations, REI Hub CSV, YNAB past budgets; P&L and budget reports.
- **M4 categorization:** rules → Jev (applied at ≥ 0.90 confidence) → review queue; 3 accepts of a payee create a rule. Runs after every import.
- **M3 bank imports:** QFX/OFX, generic CSV (per-bank column profiles), SimpleFIN (every 6 hours + on demand). Overlapping imports from different sources merge instead of duplicating.

## Importing from YNAB

Inside the container (the CLI talks to the running server):

```sh
# API (needs YNAB_TOKEN). Pulls full history of the last-used plan.
docker compose exec wmma wmma import ynab-api \
  --default-entity personal \
  --account "Acme Checking=bank:acme"

# Register CSV export
docker compose exec wmma wmma import ynab-csv /data/register.csv \
  --account "Chase Sapphire=credit"

docker compose exec wmma wmma import-runs
docker compose exec wmma wmma accounts
```

`--account "NAME=KIND[:ENTITY]"` sets the kind and default entity for an account the first time it is seen (CSV exports don't say whether an account is a credit card, so set those). Every import is safe to re-run.

## Bank imports

```sh
# QFX/OFX (bank or credit card). First time: --account SLUG links to an existing account,
# otherwise one is created from the statement.
wmma import qfx /data/chase-march.qfx

# Generic CSV: define a column profile once per bank, then import into an account.
echo '{"columns":{"date":"Date","payee":"Description","amount":"Amount"}}' > /data/chase.json
wmma csv-profile set chase /data/chase.json
wmma import csv /data/chase-march.csv --profile chase --account main-checking

# SimpleFIN (connect it in Settings). Also runs on SIMPLEFIN_SYNC_CRON.
wmma sync simplefin

# Records that could match more than one existing transaction
wmma duplicates
wmma duplicate <id> merge --wmma-id <ID>   # or: import | discard
```

Profile fields: `columns.{date,payee,memo,amount | debit+credit,id}`, `dateFormat`, `invertAmount`, `delimiter`, `skipRows`.

### Connect SimpleFIN

In WMMA, open **Settings → SimpleFIN bank sync**, then open your [SimpleFIN
Bridge account](https://beta-bridge.simplefin.org/my-account) and add the banks
you want to connect. Create and copy a one-time Setup Token, paste it into WMMA,
and select **Connect SimpleFIN**. WMMA claims it once and stores the resulting
Access URL encrypted; it does not display or log the Access URL.
No server environment variables are needed. WMMA stores the claimed Access URL
encrypted using a generated key in a separate persistent Docker volume. After
connecting, open **Imports**, switch on the accounts to sync and select **Sync
now**. New bank accounts are created automatically on the first sync; review them
under **Accounts**.
SimpleFIN only provides the last 90 days, so WMMA adds an opening balance for
everything before that. If an account also holds statements, YNAB or manual
entries, WMMA shows the difference after a sync and lets you add it yourself
(also `wmma opening-balance <account-slug>`).
Back up the `wmma-secret-key` volume along with `wmma-data`; the encrypted
credentials cannot be recovered without it. `WMMA_SECRET_KEY` remains available
only to migrate secrets from older deployments.

WMMA syncs every 6 hours. To sync sooner, use the ↻ button on **Activity** (or pull down,
when WMMA runs from your home screen), **Sync now** on **Imports**, or `wmma sync
simplefin`. This fetches what SimpleFIN holds right now. It can't make SimpleFIN
check your bank, which happens about once a day, and pending transactions are not
imported.

SimpleFIN allows about 24 requests a day and disables connections that keep going
over. WMMA therefore never makes more than 12 requests in 24 hours, scheduled syncs
included, and allows one manual sync every 15 minutes. **Activity** shows how many
are left, from WMMA's own log (SimpleFIN doesn't report usage). If SimpleFIN warns about too
many requests, all syncs pause for 24 hours. A scheduled sync that would go over is
skipped, and the next one catches up. WMMA can't see requests from other apps that
use the same SimpleFIN connection.

## Web UI

Open `https://wmma.<your-tailnet>.ts.net` on your phone or computer (add it to your home screen for an app-like feel).

- **Home**: one month at a time (← / → to move), built from widgets you can hide, reorder and resize: insights, income / spending / savings, spending pace against last month and your usual month, where it went, net worth, income vs spending, what changed, a day-by-day heat map, upcoming bills, money flow, budget, top merchants, businesses and recent activity
- **Budget**: Overview shows one month by itself: what is left, the last six months, and categories sorted by what needs attention; tap one to change its limit or see its transactions, or build limits from your usual spending. Table keeps planned / actual / remaining with rollover
- **Click any number**: slices, bars, days, Sankey ribbons and totals open a drawer with that slice's transactions, 12-month history and breakdown. Drill further from there, step to another month, or recategorize in place; Back steps out one level
- **Review**: the swipe game. Jev's top pick starts out selected; tap another suggestion to select it instead. Swipe right (or Accept) to apply the selected one, left to decide later (the card comes back at the end and doesn't hold up the current milestone; tap the **Later** pill or press L to go back to these cards any time), or tap Other for the full category list (keyboard: → / ← / ↓). Tap a pill at the top (Later, Today, Week, … Year) to review only those cards, starting with the ones the shorter pills don't cover; tap it again, or All, for the whole queue. **Undo** (⌘Z / Ctrl+Z) steps back one card at a time, including any rule that swipe taught. Tick **Always** (or press A), on the card or in the category list, to make the choice a rule right away, for any amount or only this exact one. Otherwise the 3rd accept of a payee teaches a rule
- **Activity**: search and filter transactions; tap one to change category, entity or memo, or split it
- **Reports**: cash flow (bars or Sankey, optionally split by business), spending, income, trends (category by month), compare two periods, habits, year in review, and P&L. Save a report with its range, chart and filters to reopen it on any device
- **Accounts**, **Imports** (upload QFX / bank CSV / YNAB CSV / REI Hub, sync SimpleFIN or YNAB, resolve possible duplicates), **Settings** (Jev key, appearance)

Pick an entity (or "All entities") from the pill at the top of each screen.

### Try it locally with Docker

This runs WMMA in Docker and a small identity proxy on your computer. The proxy
stands in for Tailscale Serve during local testing. The container port is
published on host loopback, and the proxy also listens on `127.0.0.1`; this
setup is only for local development, not deployment.
Docker must be installed and running. The image is `linux/amd64` only, because
that is the architecture hledger publishes (Apple Silicon runs it under emulation).

Pull the image and create persistent volumes:

```sh
docker pull ghcr.io/spuder/wmma:latest
docker volume create wmma-example-data
docker volume create wmma-example-secrets
```

Start the app in one terminal. `WMMA_HOST=0.0.0.0` lets the published port
reach the app, which otherwise listens only on the container's localhost:

```sh
docker run --rm --name wmma-example \
  -p 127.0.0.1:3000:3000 \
  -e WMMA_HOST=0.0.0.0 \
  -e WMMA_ALLOWED_USERS=test@example.com \
  -v wmma-example-data:/data \
  -v wmma-example-secrets:/var/lib/wmma-secrets \
  ghcr.io/spuder/wmma:latest
```

In a second terminal, start the local identity proxy:

```sh
WMMA_DEV_USER=test@example.com bun run dev:proxy
```

Open <http://127.0.0.1:8080>. To populate the app with synthetic data, run in
a third terminal:

```sh
WMMA_DEV_USER=test@example.com bun run demo:seed
```

Stop the app with Ctrl-C. The named Docker volume keeps its data between runs;
remove it with `docker volume rm wmma-example-data` to start fresh.

## Entities, budgets, transfers, assets

```sh
wmma entity add "Acme LLC" schedule_c          # personal | schedule_c | s_corp_1120s | partnership_1065 | schedule_e
wmma entity archive acme-llc 2026-12-31          # closes its accounts; history stays in reports
wmma budget set household Expenses:Food:Groceries 2026-03 400.00
wmma report budget --entity household --month 2026-03
wmma report pnl --entity acme-llc --from 2026-01-01 --to 2026-12-31
wmma transfer acme-checking personal-checking 1000.00 2026-03-15 owner draw
wmma valuation house 2026-06-30 410000.00
wmma contribution kids-account 1000.00 2026-07-04 government   # money from outside WMMA into an investment
wmma shares kids-account SPYM 12.5 2026-09-30                 # how many shares an investment holds
wmma import reihub /data/reihub.csv --account rental-checking
wmma import ynab-api --include-budgets           # or: import ynab-csv register.csv --plan-file plan.csv
```

REST: `GET|POST /entities`, `PATCH /entities/:slug`, `POST /accounts`, `PATCH /accounts/:slug`, `GET|PUT /budgets`, `POST /transfers`, `POST /contributions`, `POST /shares`, `POST /valuations`, `GET /reports/pnl`, `GET /reports/budget`; REI Hub via `POST /imports` with `type=reihub` (options: `account`, `accountMap`, `properties`, `defaultEntity`, `columns`, `invertAmount`).

### Accounts SimpleFIN can't reach

Add the account under **Accounts** as an investment, with its current value, then use **Update value** every month or so (WMMA shows a reminder after 35 days). **Record contribution** takes money from a cash account, or from outside WMMA for gifts and employer or government deposits; neither counts as income or market gain. An entry dated before a value you already recorded leaves that value as it was.

An investment can be tracked in **shares** instead of dollars: choose it when adding the account, or use **Update value → Track in shares instead**. The ledger then holds the number of shares and what they cost. The value shown is an estimate from the latest price and is not recorded: past months show cost, the current month shows the estimate. Enter the shares each contribution bought, and use **Update shares** with the total on a statement to pick up reinvested dividends. If the price can't be found, the account shows its cost. Prices are looked up about once a day from Yahoo Finance (an unofficial source; only the ticker is sent), and only when an account holds shares. Moving money out of a share account and accounts synced by SimpleFIN are not supported.

## AI access (MCP)

WMMA serves MCP (Streamable HTTP) at `/mcp`, behind the same Tailscale auth. From a machine on your tailnet:

```sh
claude mcp add --transport http wmma https://wmma.<your-tailnet>.ts.net/mcp
```

Read tools: `list_entities`, `list_accounts`, `search_transactions`, `get_pnl`, `get_cashflow`, `get_budget_vs_actual`, `get_net_worth`, `get_spending_by_category`, `get_review_queue`, `list_payees_missing_logos`.
Write tools: `categorize_transaction`, `set_entity`, `split_transaction`, `create_rule`, `update_mapping`, `set_budget`, `record_valuation`, `record_transfer`, `record_contribution`, `record_shares`, `run_simplefin_sync`, `set_payee_logo`, `fetch_logos`. Every call is recorded in `audit.log`.

## REST API (`/api/v1`)

| | |
| --- | --- |
| Entities & accounts | `GET/POST /entities`, `PATCH /entities/:slug`, `GET/POST /accounts`, `PATCH /accounts/:slug`, `POST /accounts/:slug/opening-balance` |
| Transactions | `GET /transactions?from&to&account&entity&category&text&limit&offset`, `PATCH /transactions/:id` (`category`, `entity`, `memo`), `POST /transactions/:id/split`, `POST /transfers`, `POST /contributions`, `POST /shares`, `POST /valuations` |
| Categorization | `GET /review`, `POST /review/:id`, `POST /review/:id/undo`, `GET/POST /rules`, `GET/PUT /mappings` (`apply: true` regenerates), `POST /categorize` |
| Imports | `POST /imports` (multipart: `ynab-csv`, `qfx`, `csv`, `reihub`), `POST /imports/ynab-api`, `POST /sync/simplefin`, `GET /import-runs`, `GET/PUT /csv-profiles[/:name]`, `GET /duplicates`, `POST /duplicates/:id` |
| Recurring | `POST /recurring/assign` `{key, entity, future?}`: tag every transaction in a recurring series (key from `/reports/recurring`) with a business; by default also adds a rule so future charges get it |
| Budgets | `GET/PUT /budgets` (Expenses categories, or planned income for Income categories) |
| Reports | `GET /reports/pnl`, `/reports/cashflow`, `/reports/budget`, `/reports/budget/history`, `/reports/networth`, `/reports/spending`, `/reports/trend` |
| Dashboard and drill-down | `GET /reports/dashboard?month` (everything the dashboard shows for a month, with insights), `/reports/explore?kind&from&to&accounts&merchant` (one slice of spending or income: total, earlier period, 12-month history, breakdowns, transactions), `/reports/compare?from&to&vs=previous\|year` (two periods side by side; a period in progress is compared with the same days of the earlier one). All take the filters below |
| Report pages | `GET /reports/overview?entity&from&to` (totals, categories, merchants, stats; all time without dates), `/reports/series?entity&from&to&interval&stack&top` (income/expenses per day/week/month/quarter/year), `/reports/balances?entity&from&to&interval` (account balances, flows and valuations over time), `/reports/recurring?entity`, `/reports/businesses?from&to`, `/reports/statement?entity&from&to&interval` (P&L with tax-form lines). Report endpoints also take `entities=slug,slug` to show only those businesses, `exclude=slug,slug` to leave businesses out, and `exclude_categories=Expenses:Taxes,...` to hide categories (with their subcategories) |
| Settings | `GET/PUT /settings` (`settings: {"ui.*": ...}`, `jevApiKey`) |
| Logos | `GET /logos` (payee → logo map), `GET /logos/coverage`, `POST /logos/prefetch`, `GET /logos/img/:domain`, `POST /logos/img/:domain/retry`, `PUT/DELETE /logos/payees/:payee` (`domain` or `glyph`; `PATCH /accounts/:slug` takes `logoDomain`) |

## Merchant logos

Transactions, the review card and accounts show the merchant's or bank's logo instead of initials. Each payee resolves to a website domain: a per-payee override (set from the transaction sheet, or by an AI client with `set_payee_logo`), then built-in hints for national brands in `src/logos/seed.ts`, then a payee that names its own `.com`, then the bank memo. Transfers, deposits, payroll, interest and similar get an emoji instead. Bank accounts use the institution domain SimpleFIN reports, or their name.

Local shops and regional banks are per-install data, kept in your database rather than the code. Set them from the transaction sheet, or in bulk from a JSON file (keep it in the git-ignored `data/` directory):

```sh
wmma logos import data/logo-overrides.json
# {"payees": {"Maple Street Bakery": "maplestreetbakery.com"}, "accounts": {"joint-checking": "examplecu.org"}}
```

The server fetches each domain's icon once from the site itself (its Apple touch icon first — the square app-style icon sites make for phone home screens — then `<link rel="icon">` and web manifest icons), falling back to Google's and DuckDuckGo's favicon services, and keeps it in SQLite indefinitely. A site with no logo is looked up again only when you open one of its transactions (at most every 10 minutes). The browser only loads `/api/v1/logos/img/<domain>`; only website names leave the server. Tap the logo in a transaction to visit the merchant's website or pick a different site. Settings → Merchant logos shows coverage and the most frequent payees without one, and can turn fetching off. `wmma logos` prints coverage; `wmma logos fetch` fetches anything missing (also done after each scheduled SimpleFIN sync that adds transactions).

## Categorization

Every import runs new uncategorised transactions through: rules → Jev (`JEV_API_KEY`; applied when confidence ≥ 0.90) → review queue. Without a Jev key, unknown transactions go straight to the queue.

```sh
curl -H "Tailscale-User-Login: $ME" localhost:3000/api/v1/review                 # pending items with Jev's top 3
curl -H "Tailscale-User-Login: $ME" -X POST localhost:3000/api/v1/review/<wmma_id> \
     -d '{"account":"Expenses:Food:Groceries"}'                                    # accept / change (a "swipe")
curl -H "Tailscale-User-Login: $ME" -X POST localhost:3000/api/v1/rules \
     -d '{"match":{"payeeContains":"costco"},"target":"Expenses:Food:Groceries"}'
curl -H "Tailscale-User-Login: $ME" -X POST localhost:3000/api/v1/categorize      # re-run on the backlog
```

The 3rd time a payee is accepted into the same category, WMMA creates a rule for it. Rule `match` fields: `payeeKey`, `payeeContains`, `amountMin`/`amountMax` (signed cents), `account`.

REST: `POST /api/v1/imports/ynab-api` (JSON options), `POST /api/v1/imports` (multipart: `type=ynab-csv`, `file`, `options`), `GET /api/v1/import-runs`, `GET /api/v1/accounts`, `POST /api/v1/sync/simplefin`, `GET|PUT /api/v1/csv-profiles[/:name]`, `GET /api/v1/duplicates`, `POST /api/v1/duplicates/:id`.

## Run with Docker Compose

WMMA is only reachable through [Tailscale Serve](https://tailscale.com/kb/1312/serve), set up by [docktail](https://github.com/marvinvr/docktail). Run docktail on the Docker host first; the `docktail.*` labels in `compose.yaml` make it serve WMMA as the Tailscale service `svc:wmma` on port 443. No ports are published.

```sh
cp .env.example .env        # fill in, or use op:// references
op run --env-file=.env -- docker compose up -d
```

`compose.yaml` pulls the prebuilt image `ghcr.io/spuder/wmma` from GitHub Container Registry, built by [`.github/workflows/docker.yml`](.github/workflows/docker.yml).
Tags: `latest` (current `main`), `sha-<commit>` for every push to `main`, and `X.Y.Z` / `X.Y` for `vX.Y.Z` release tags. Pin one of those in `compose.yaml` if you'd rather update on your own schedule. To update: `docker compose pull && docker compose up -d`.

Then open `https://wmma.<your-tailnet>.ts.net`. Only Tailscale users in `WMMA_ALLOWED_USERS` get in. Data lives in the Docker volume `wmma-data` (`wmma_wmma-data` on the host), next to `wmma-secret-key`; back both up yourself, for example:

```sh
docker run --rm -v wmma_wmma-data:/data -v wmma_wmma-secret-key:/secrets -v "$PWD":/backup alpine \
  tar czf /backup/wmma-backup.tgz /data /secrets
```

Upgrading from an older `compose.yaml` that bind-mounted `./data`? Copy it into the volume once before starting the new stack:
`docker compose up --no-start && docker cp ./data/. wmma:/data/ && docker run --rm -v wmma_wmma-data:/data alpine chown -R 10001:10001 /data`.

The same `compose.yaml` works as a [Dockhand](https://github.com/Finsys/dockhand) git stack: it has no relative bind mounts and no `.env` file requirement, so set the variables on the stack.

| Variable | Purpose |
| --- | --- |
| `WMMA_ALLOWED_USERS` | comma-separated Tailscale login names (required) |
| `WMMA_TZ` | timezone, default `UTC` |
| `WMMA_DATA_DIR` | default `/data` |
| `YNAB_TOKEN` | YNAB personal access token (for `import ynab-api`) |
| `SIMPLEFIN_SYNC_CRON` | SimpleFIN sync schedule (default `0 */6 * * *`, every 6 hours); connect accounts in Settings. Scheduled syncs count toward the limit of 12 requests a day and are skipped once it is reached |
| `JEV_API_KEY` | Jev (TypeSafe) API key; optional `JEV_BASE_URL`, `JEV_MODEL`, `JEV_TIMEOUT_MS` (per request, default 30000) |
| `WMMA_SECRET_KEY` | Optional legacy migration key; new deployments generate a key in the persistent `wmma-secret-key` volume |

## Website

The product site is plain HTML, CSS and JS in [`site/`](site), with no build step. Preview it with `bunx serve site` (or any static server).
Pushes to `main` that touch `site/` publish it to GitHub Pages through [`.github/workflows/pages.yml`](.github/workflows/pages.yml).
The figures shown on it are made up.

## Development

Requires [Bun](https://bun.sh) 1.4.4 (`mise install`) and, for the integration tests, `hledger` and `hledger-web` on `PATH` (or `HLEDGER_BIN` / `HLEDGER_WEB_BIN`). Tests needing them are skipped otherwise.

```sh
bun install
bun test
bun run typecheck
WMMA_DATA_DIR=./data WMMA_ALLOWED_USERS=you@example.com bun run dev
curl -H 'Tailscale-User-Login: you@example.com' localhost:3000/api/v1/status
```

## License

MIT
