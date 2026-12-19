# OBN daily on-chain analytics

This repository holds the worker that reads Olive Branch Network's finalized on-chain history on Base once a day, and the data it publishes. The worker sends no transactions and needs no wallet key.

- **Code** is on `main`: the worker (`run.mjs`, `core.mjs`), an optional faster first import (`bootstrap.mjs`), the last check before publishing (`publish-check.mjs`), and their tests.
- **Data** is on the [`data` branch](../../tree/data): `analytics.json` (daily chart series, the file the sites read) and `state.json` (the worker's checkpoint: public on-chain wallet balances and an exact block position). Both files are written only by the daily job.

The published chart data is at:

```
https://raw.githubusercontent.com/Olive-Branch-Network/analytics/data/analytics.json
```

The OBN app reads that address on its server, checks the shape, and never shows data older than the copy it was built with. If the address cannot be read, it keeps showing that built-in copy. Nonprofit pool cards read the Lens contract directly and do not depend on this data.

## Definitions

- **Active Stakers:** distinct addresses with positive stake across any pool, including nonprofit bootstrap positions. A wallet in two pools counts once.
- **Total Staked:** sum of current staking balances, in OBN.
- **Total Contributed:** cumulative `CharityDistributed`, `CharityFundDistributed`, and the nonprofit's own-pool `Claim` rewards from its seed stake. A claim qualifies only when its recipient matches that pool's charity wallet at that exact event position. `PoolAdded` and `CharityWalletUpdated` track historical recipients, including migrations; removed pools cannot qualify treasury claims as nonprofit rewards. Each event's actual minted amount is counted once. Excludes seed principal, ordinary staker claims, pending/unminted rewards, `CharityAllocated`, treasury distributions, and direct donations outside these events.

Daily points are UTC end-of-day balances, with the most recent day showing the last indexed finalized block. Only the display converts exact integer token amounts into JavaScript numbers.

## Automatic operation

**Daily analytics** (`.github/workflows/daily.yml`) runs every day at 07:41 UTC and can be started by hand from the Actions tab. GitHub may start scheduled runs hours late. It has two jobs:

1. `index` installs the dependencies, runs the tests, restores the checkpoint from the `data` branch and runs the worker. Its token can only read.
2. `publish` is the only job that can write. It runs no dependency code: `publish-check.mjs` (Node only) accepts exactly the two expected files, refuses malformed data and anything older than what is already published, and the job then commits them to the `data` branch with a plain push.

Nothing is merged into `main` and no pull request is opened, so branch rules on `main` never block the daily data. Publishing to `data` does not start any other workflow.

The default is Base's free public RPC. Optionally set the Actions secret `ANALYTICS_RPC_URL` to another Base mainnet RPC with historical `eth_getCode` and `eth_call` access. If log requests need a separate provider, set the Actions secret `ANALYTICS_LOG_RPC_URL`; the worker verifies that both endpoints use Base mainnet. Set the repository variable `ANALYTICS_LOG_RANGE` only if needed; otherwise the worker remembers an accepted range. It shrinks requests when providers enforce a smaller range. Transient RPC failures receive up to seven attempts, with exponential delays of 2–30 seconds and longer provider `Retry-After` delays honored when the remaining time budget allows. Persistent failures still fail the job, preserving the saved checkpoint and last good charts; retries do not turn missing data into a successful publication.

The `data` branch holds a verified history and checkpoint covering September 6, 2025 onward, and each run continues from it. When rebuilding from scratch, the worker discovers the proxy's original deployment using historical code reads; initial backfill can require many runs, especially with small provider block-range limits. Run it again to resume immediately rather than waiting for the next day. Daily runs read only new blocks. Standard GitHub-hosted runners are free for public repositories. Provider and Actions limits still apply.

All worker RPC requests, including retries and concurrent header reads, share a pacer with a default minimum interval of 250 ms. Set the repository variable (or local environment variable) `ANALYTICS_RPC_INTERVAL_MS` to a positive integer to tune this interval for the provider's compute-unit allowance and other traffic on the account. Header reads are sent individually to avoid batch bursts. HTTP-200 JSON-RPC errors reporting `request limit reached` are retried with bounded backoff, like HTTP 429 responses. Pacing reduces throughput errors but cannot guarantee capacity on a shared account. Very small allowed log ranges may require multiple runs to catch up within the configured indexing budget; a successful partial backfill does not refresh the published charts.

### Denim capacity

Denim produces 432,000 blocks per day. Production keeps the Alchemy public log
endpoint and its 100-block limit, so a day is 4,320 ranges. One `eth_getLogs`
request covers both contracts, and block headers are read once per 50 ranges
rather than once per range. A quiet day is about 4,400 requests, or about 19
minutes at the 250ms pace, inside the 1,500-second worker budget. Monitor
successful `Published` messages and `throughTimestamp`, not just green workflow
status: budget exhaustion deliberately preserves the last good charts. Rerun the
workflow to clear a backlog after a provider outage or a delayed schedule.

Checkpoints survive failed or time-limited runs: the job publishes the checkpoint even when the worker stopped early, and leaves the chart data unchanged. The worker writes chart data only after reaching the finalized tip and matching `globalTotalStaked` and `uniqueStakersGlobal`. A finalized block hash mismatch stops processing for investigation; it never silently resets history. Wallet-change events trigger historical balance reads to handle `migrateBootstrap`, which does not emit deposit/withdraw events.

Checkpoint schema 3 includes per-pool payment totals, daily active-staker history, historical charity wallets, and processed annual-vote cycles. Earlier checkpoints are rejected; rebuild in a fresh state directory from deployment. Schema 2 staking RPC archives remain reusable because their event coverage is unchanged. Governance payouts are read separately from the annual governance proxy, starting at its discovered deployment block. The frontend snapshot retains schema 1 and adds a `pools` map.

## Nonprofit pool data

The `pools` map in `analytics.json` feeds the expanded nonprofit cards in the app: daily indexed receipts and a daily pool active-staker series (including the nonprofit seed position). Pool history starts at pool creation and includes quiet days. Each finalized pool count is checked against the Lens contract's `listPoolsBasic` result before publishing, using one read for all pools.

- **Contributions:** `CharityDistributed` amounts paid to that pool's nonprofit; excludes distributions after the pool was removed.
- **Seed claims:** the nonprofit's own-pool `Claim` rewards, following historical charity wallet changes.
- **ExtendOliveBranch · annual vote:** actual `Phase2Executed` payout amounts from annual governance proxy `0x1135d5fEA8098b09b4ED3AFbfFDc7B248359D270`. Zero-participation rollovers and projected awards are excluded. Historical recipient wallets are mapped to their nonprofit pool; ambiguous or unknown recipients stop publication rather than assigning a payment incorrectly. Each cycle is counted once.

The expanded card shows one **Contributions Received** balance: contributions plus seed claims plus annual-vote payouts. The dataset keeps these components separate for accounting. Annual payouts are not added again to the network contribution series, which already counts inflows to the charity fund. Receipts exclude seed principal and pending rewards. A missing or failed history response shows unavailable status instead of fabricated zero balances.

If balances become negative or reconciliation fails, retain the checkpoint for diagnosis and rebuild from deployment with complete RPC history. Do not skip the failing events or publish the partial state. A changed historical data source cannot repair already-indexed days merely by continuing from a later cursor.

## Rebuilding on purpose

The publish check refuses a checkpoint or chart data older than what is on the `data` branch. To rebuild history deliberately (for example after a checkpoint schema change), first remove `state.json` from the `data` branch by hand in a commit that says why, keep `analytics.json` so the sites keep their charts, then run the workflow until it reports `Published`. If the rebuilt data ends at an earlier block than the published data, remove `analytics.json` in the same way; the app then shows its built-in copy until the rebuild completes.

## Repository settings

- Actions must be allowed to run; the workflows ask for their own permissions, so the default token permission can stay read-only.
- Recommended rules: on `main`, require a pull request; on `data`, block deletion and force pushes. The daily job only adds ordinary commits.
- Optional Actions secrets `ANALYTICS_RPC_URL` and `ANALYTICS_LOG_RPC_URL`, and variables `ANALYTICS_LOG_RANGE` and `ANALYTICS_RPC_INTERVAL_MS`, select a faster provider. Without them the job uses public endpoints and needs about 19 minutes for a quiet day.
- GitHub disables scheduled workflows in a public repository after 60 days without repository activity. If the charts stop updating, check first that the schedule is still enabled on the Actions tab.

## Local import

From the repository root, using Node 22 or newer, after `npm ci`:

```powershell
$env:ANALYTICS_RPC_URL = 'https://mainnet.base.org'
$env:ANALYTICS_STATE_DIR = '.analytics'
node run.mjs
```

Optional limits: `ANALYTICS_MAX_SECONDS` (default 480), `ANALYTICS_MAX_REQUESTS` (default 20000), `ANALYTICS_LOG_RANGE` (initial default 10000). Re-run with the same state directory until it reports `Published`. Keep the state file for later updates; do not substitute an upgrade block for deployment history.

To continue locally from the published checkpoint instead of rebuilding, create `.analytics` and copy `state.json` from the `data` branch into it before running the worker. Chart data and its checkpoint belong together: publish both or neither.

Run `npm test` for the worker and publish-check tests.

### Optional faster initial import

`bootstrap.mjs` downloads finalized contract logs directly through JSON-RPC in four concurrent block ranges, saving completed ranges so interrupted downloads can resume. It discovers the deployment block automatically and verifies the checkpoint block hash. The default range is 2,000 blocks; `ANALYTICS_LOG_RANGE` can override it for providers supporting larger ranges. `ANALYTICS_BOOTSTRAP_CONCURRENCY` accepts 1–16 (default 4); use a concurrency within your provider's limits. The regular worker then verifies range anchors and reconciles balances. No third-party explorer index is used.

Dates for pre-Denim history use Base's two-second block clock, verified against the first/last event headers and the range's ending block. Denim's 200ms blocks do not match that cadence, so the worker fetches individual event block timestamps instead. See the [Base derivation rules](https://docs.base.org/base-chain/specs/protocol/consensus/derivation) and [full blocks versus Flashblocks](https://blog.base.dev/accelerating-base-with-flashblocks). Finalized checkpoint hashes are checked on every restart.

With the same local environment as above:

```powershell
node bootstrap.mjs
$env:ANALYTICS_LOGS_FILE = '.analytics/bootstrap-logs.json'
node run.mjs
```

Optionally set `ANALYTICS_LOG_RPC_URL` to a separate Base RPC for log requests while `ANALYTICS_RPC_URL` handles block headers and historical contract reads. Local runs default to the same provider. The daily workflow uses the Alchemy public Base endpoint for logs in 100-block ranges unless `ANALYTICS_LOG_RPC_URL` is set as an Actions secret. Contract and header reads still use `ANALYTICS_RPC_URL`. The workflow explicitly overrides the range saved in the checkpoint and allows 25 minutes of indexing within its 35-minute job timeout.

## License

The code and the published data are under the [MIT License](LICENSE).
