<div align="center">

# Kept

**An AI agent that holds a token's market maker to its contract, and pays them only for the liquidity they deliver.**

CoinGecko data · Claude (`claude-opus-5-5`) · Squads multisig on Solana devnet

[![Kept demo video](docs/img/video.png)](https://youtu.be/xZeUBgc2Ndg)

**[▶ Watch the demo (2:24)](https://youtu.be/xZeUBgc2Ndg)** · [Try it in one minute](#try-it-in-one-minute-no-keys) · [How it works](#what-the-agent-does) · [Where it stands](#where-it-stands)

</div>

---

Every 5 minutes Kept measures spread and ±2% order-book depth on every venue where a token trades, centralised exchanges and Solana DEX pools alike, using CoinGecko data. When a venue falls below the mandate, **Claude investigates** and writes a notice in which every figure is a stored fact: a value read from a CoinGecko response (which you can open), computed from such responses (which it cites), or a mandate term. At the end of each period Kept proposes the retainer payment in a **Squads multisig**, scaled to the uptime the market maker delivered. **The agent can propose a payment; only humans can approve it.**

> [!NOTE]
> **Illustrative terms.** The mandates here are example market-making terms applied to real CoinGecko venue data. Kept does not say who, if anyone, makes markets in these tokens. Findings describe venues that were below the mandate's thresholds, not anyone's intent. Settlement runs on Solana **devnet** with a test USDC mint that has no value.

Built for the CoinGecko × Superteam *Long Tail* hackathon, AI Agents track. Everything in this repository was written from 10 December 2026.

## Contents

- [Try it in one minute (no keys)](#try-it-in-one-minute-no-keys)
- [The problem](#the-problem)
- [What the agent does](#what-the-agent-does) · [Guardrails](#guardrails)
- [Where it stands](#where-it-stands)
- [What it looks like](#what-it-looks-like)
- [How the CoinGecko API is used](#how-the-coingecko-api-is-used)
- [How Solana is used](#how-solana-is-used)
- [Run it yourself](#run-it-yourself)
- [Demo video](#demo-video)
- [Data notes and limits](#data-notes-and-limits)
- [Layout](#layout)

## Try it in one minute (no keys)

```bash
npm install
npm run demo        # dashboard at http://localhost:4747 on recorded data in demo-data/ (marked REPLAY)
npm run verify -- --period 2026-12-10 --data demo-data               # a held day: verifies, then NOT PAYABLE (exit 3)
npm run verify -- --period 2026-12-12 --data demo-data               # the day a person settled on devnet: all checks pass
npm run verify -- --period 2026-12-10 --data demo-data --chain       # also against devnet (exit 4 if devnet can't be read)
npm run verify -- demo-data/reports/kmno-illustrative/<report>.json   # re-checks a report against the recorded raw data
npm run tamper -- demo-data/reports/kmno-illustrative/<report>.json   # and shows forged copies failing
```

`demo-data/` is a replay of real collected CoinGecko data, made with `npm run export-demo`. It includes Claude's investigations and the settlement reports. Traders' wallet addresses are left out: the raw wallet-transfers responses are withheld (the evidence chain still binds their hashes), so `verify` on demo-data checks the balance floor but can't re-derive transfer alerts.

## The problem

Solana token teams pay market makers a monthly retainer and often lend them tokens. The contract sets KPIs: maximum spread, minimum depth within ±2% of mid on each side, and uptime. In practice the only evidence a team gets is the market maker's own report. Commercial trackers are daily, closed, CEX-only and not tied to payment.

The first sample Kept stored shows why this matters. On 10 Dec 2026 at 19:21 UTC, KMNO/USDT on MEXC had **$54k of 24h volume, a 0.65% spread and $670 of bids within 2% of mid**: selling $670 of KMNO would have moved the price 2%. On Binance in the same minute, the same pair had a 0.11% spread and $165k+ on each side. MEXC stayed that thin all night, and Claude called it a market-maker breach.

## What the agent does

```
 every 5 min        ┌──────────────┐   raw JSON + sha256    ┌──────────────┐
 CoinGecko  ──────▶ │  collector   │ ─────────────────────▶ │ SQLite store │
 tickers, pools,    └──────────────┘                        └──────┬───────┘
 prices                                                            │
                    ┌──────────────┐  slot statuses, outages,      │
                    │ rule engine  │ ◀─────────────────────────────┘
                    │ (pure code)  │  uptime, payout
                    └──────┬───────┘
          breach ≥ 30 min  │
                    ┌──────▼───────┐  tools: venue history, exchange across tokens,
                    │ investigator │  token across venues, market context, news,
                    │ (Claude)     │  exchange profile, DEX pools
                    └──────┬───────┘  → excused / mm_breach / needs_human + notice
                           │
                    ┌──────▼───────┐  apply verdicts, guardrails, one proposal per period
                    │  settlement  │ ──▶ Squads v4 vault transaction + proposal (devnet)
                    └──────────────┘      USDC transferChecked + memo with report sha256
```

**Agent loop** (`src/agent/loop.ts`). Ties the steps below together with no one at the keyboard. After every sample it investigates, notifies (Telegram, Discord or Slack), watches the loaned tokens, and settles each period when it closes, through the same guarded path as the CLI.

1. **Collector** (`src/collector`). Every 5 minutes it stores each CoinGecko response gzipped, with its URL, fetch time and sha256, and normalises the tickers into one row per venue.
2. **Rule engine** (`src/sla/score.ts`). Pure functions with tests. A 5-minute slot is *ok*, *breach*, *excused* or *no data*. Stale or missing data is never counted as a breach. A SOL or BTC move above the mandate threshold excuses a slot. Uptime is ok ÷ (ok + breach). Payout runs linearly from 0 at `zero_at` to the full retainer at `full_at`, minus penalties for over-long outages, rounded down to the micro-USDC. Below 90% evidence coverage the period is labelled *insufficient evidence* and pays the lower of the contract default and the measured amount, so missing data never pays more than measured delivery. Slots where Kept's own collector was down are reported separately ("collector up") and never count against uptime. One exception, on purpose: an outage lasts from its first breach to its last, so a gap in the data inside an outage counts toward its length. Otherwise a missing or deleted run could split an outage under the mandate's limit.
3. **Investigator** (`src/agent`). Claude (`claude-opus-5-5`, adaptive thinking, high effort) runs a tool loop through the Messages API tool runner. It checks whether the venue's exchange was degraded for every other token, whether the token's other venues held up, whether the market moved, and what the news says. It then classifies the incident.
   - **It never writes a number.** Each tool registers every figure it returns as a fact (`f1`, `f2`, …) with its source. The notice cites facts as `{{f12}}`, code fills them in, and `submit_finding` rejects any notice with a digit outside a reference, or a quantity written as a word ("three times", "half").
4. **Decision brief** (`src/agent/brief.ts`). When a guardrail holds a closed period, Claude drafts what the person needs to decide. For each guardrail it recommends *override* or *keep holding*, with the reason, from the report and the investigations. If the evidence supports it, it can propose one change of terms from the next period on, such as dropping a venue or a threshold. Code applies that change to the mandate and validates it; Claude never writes the YAML. It can also draft a note to the market maker. The brief follows the same fact-reference rule as the investigator. The agent sends it as a notice, and the dashboard shows it under the held period. The person still decides.
5. **Settlement** (`src/settle`). It applies accepted verdicts (excused incidents stop counting against the market maker) and enforces the guardrails. It then has the agent create a Squads v4 vault transaction and proposal: test-USDC `transferChecked` from the vault to the payee, plus an SPL memo carrying the report's sha256.
6. **Inventory watch** (`src/collector/inventory.ts`, `src/sla/inventory.ts`). Teams lend market makers tokens, and the fear is that the MM sells them. Every run Kept reads the balance of each loan wallet in the mandate and its outgoing transfers of the token, through CoinGecko's Solana wallet endpoints. Without an Analyst key it falls back to Solana RPC for balances. It raises an alert when the summed balance falls under the floor (`loaned_amount × floor_fraction`, one alert per dip), or when a single outflow of at least `large_transfer_fraction` of the loan goes to an address off the allowlist, such as an undeclared exchange deposit. Moves between the loan wallets are ignored. Alerts block settlement until a human passes `--accept-inventory`.
7. **Dashboard** (`src/server`). Shows the venue grid with one-click raw evidence, the uptime heatmap, incident cards with the agent's trace, loaned inventory against its floor, the settlement, and a league table of ten Solana tokens.

### Guardrails

- The agent's key is a Squads member with **Initiate permission only**, and the code path that proposes loads only that key. On this devnet demo the approver keys sit in `./keys` (gitignored) so one person can play both approvers; in real use the two approvers are other people's wallets, for example in the Squads app. Two human members (threshold 2) hold Vote and Execute. `npm run squads -- approve <i> agent` shows the chain refusing the agent's vote.
- `DRY_RUN=1` is the default: `npm run settle` prints the plan and proposes nothing until `DRY_RUN=0`.
- Settlement code refuses any RPC endpoint whose genesis hash is not devnet's.
- Payable never exceeds the retainer and is rounded down.
- One proposal per period, and none for a period that overlaps a settled one. Periods are fixed (`settlement_period_hours`, daily by default, aligned to UTC midnight). Before proposing, Kept writes a *pending* ledger entry and searches the multisig's recent vault transactions for a memo naming the period, so a crash or a wiped data folder cannot cause a second payment.
- An *excused* verdict from Claude moves money only when code corroborates it from stored data: at least half (and at least three) of the other tokens on the same exchange were degraded at the same time: missing or stale in at least half the incident's runs (and twice as often as in the six hours before), or at least twice as wide as their own usual. (A big SOL or BTC move needs no verdict: the scorer excuses those slots itself, from the cited prices.) Otherwise it counts as needing a human. News never counts as corroboration.
- A verdict covers the incident as investigated. If the breach ran on afterwards, the incident is re-investigated and counts as unresolved until then.
- Unresolved incidents (not investigated, failed, or `needs_human`) block settlement unless a human passes `--accept-unresolved`.
- Loaned-inventory alerts (balance under the floor, or a large transfer to an address off the allowlist) block settlement unless a human passes `--accept-inventory`. So does reading the loan wallets in fewer than the mandate's minimum share of slots (90%).
- Every human override flag is written into the hashed report (`approvals`), so the memo's hash covers it.
- Verdicts that move the payout by more than 10% of the retainer need a human to pass `--approve-reclass`.
- Thin evidence (below 90% coverage) pays the lower of the default and the measured amount, and blocks settlement until a human passes `--accept-thin-evidence`. Kept never infers missing data.
- When a guardrail blocks a closed period, the agent's notice says why and gives the command a human runs after reviewing it: `DRY_RUN=0 npm run settle -- <mandate> --period YYYY-MM-DD <flags>`. `verify` applies the same guardrails to the report, so a report that trips one without the override recorded in it is not payable.

## Where it stands

Kept ran unattended on a laptop from **10 Dec 19:19 UTC to 13 Dec 09:51 UTC**: 564 collection runs, Claude investigations as incidents opened and grew, and evidence-chain heads signed on devnet every 15 to 20 minutes from 11 Dec 05:40. All of it is replayable from `demo-data/`. All three closed days were **held**, each for reasons the agent stated and a person has to clear, and for each one Claude drafted a decision brief on its own. A person then settled 12 Dec on devnet.

| Period | Agent's decision | Claude's brief |
|---|---|---|
| 10 Dec (from 19:19) | Held: an unresolved Poloniex incident, thin evidence (collection began at 19:19) and loaned-inventory coverage. 289.93 of 1,000 USDC would be payable. | [Decision brief](docs/live-runs.md#decision-brief). |
| 11 Dec | Held: Poloniex `needs_human`, thin evidence (70.8% coverage) and inventory coverage. 280.26 USDC would be payable. | Override unresolved and thin evidence; keep holding on inventory. |
| 12 Dec | Held: evidence coverage 75.0% (the laptop slept with its lid closed on battery from 11 Dec 19:15 UTC, with brief wakes, until 12 Dec 06:53; Kept counts its own gaps against nobody, and will not pay on them without a person) and inventory coverage. MEXC was a breach all day (`mm_breach`, median thinner-side depth $528 against $10,000). 500.00 USDC would be payable, the contract default, below the measured 78.6%. | Override thin evidence; keep holding on inventory until the missing balance reads are explained. **Settled by a person on 15 Dec**, passing both flags (inventory was 60.7M of 60M KMNO at the end, never under the floor, no alerts): multisig transaction #2, 500 test USDC, the agent's own vote refused on chain, approved by A and B, executed. |

`npm run verify -- --period 2026-12-10 --data demo-data` verifies a held day and prints NOT PAYABLE (exit 3). `npm run verify -- --period 2026-12-12 --data demo-data` picks the report payment #2 carries and passes. With `--chain`, every payment check passes (the memo carries the report's sha256; one transfer of exactly 500 USDC from the vault to the payee; no overlapping payment), and one check fails as it should: 4 of the day's 217 runs were anchored more than 60 minutes after collection, while the laptop slept. No day met every guardrail, so the agent never proposed a payment by itself: that path is built and was tested on devnet (multisig transaction #1, a 0-USDC self-test, rejected).

## What it looks like

Screenshots of the dashboard on live data, 11 Dec 2026 06:45 UTC. `npm run demo` shows the same screens on the recorded data.

**The overview and the agent's own notices.** The closed 10 Dec period is blocked for a human, and the agent says why.

![Overview and agent activity](docs/img/overview.png)

**Uptime by venue.** Each column is a five-minute sample. Two venues stayed below the illustrative thresholds all period.

![Uptime by venue](docs/img/uptime.png)

**A live Claude investigation.** Every figure is a stored fact; hover one to see the CoinGecko response it came from.

![Claude's investigation of the MEXC breach](docs/img/incident.png)

**Settlement, and Claude's decision brief for the held 10 Dec period.** The payable amount comes from the mandate's curve. The guardrails say what blocks payment, and the brief recommends, per guardrail, whether a person should override it or keep holding. Every figure in a box is a fact with a source. The devnet multisig lets the agent only initiate a payment; two humans must approve it.

![Settlement and the devnet multisig](docs/img/settlement.png)

## How the CoinGecko API is used

| Endpoint | Used for |
|---|---|
| `/coins/{id}/tickers?depth=true&order=volume_desc` | The core dataset: per-venue `bid_ask_spread_percentage`, `cost_to_move_up_usd` / `cost_to_move_down_usd` (±2% depth), `is_stale`, `last_fetch_at` and volume, for every CEX and Solana DEX venue. Sampled every 5 minutes, up to 3 pages (300 venues) on a Pro or Analyst key, 1 page otherwise. |
| `/onchain/networks/solana/tokens/{mint}/pools` | Solana pool reserves, 24h volume and last-hour buys, sells, buyers and sellers. |
| `/simple/price` (tokens + SOL + BTC, 24h change) | Market context for the market-move excuse. |
| `/coins/{id}/market_chart` | Investigator: the token's price and volume around an incident. |
| `/exchanges/{id}` | Investigator: the exchange's trust score, rank and volume. |
| `/news?coin_id=` | Investigator: announcements, listings or maintenance that explain an incident. |
| `/onchain/wallets/{addr}/balances?networks=solana` | Inventory watch: the token balance of each MM loan wallet, every run (Analyst plan). |
| `/onchain/networks/solana/wallets/{addr}/transfers?token={mint}&direction=out` | Inventory watch: outgoing transfers of the loaned token and where they went (Analyst plan). |

CoinGecko keeps no history of order-book depth, so Kept builds its own: every figure on screen and in every notice traces back to a stored response (URL, time, sha256), which you can open from the dashboard. Data provided by [CoinGecko](https://www.coingecko.com/en/api).

## How Solana is used

- **Squads v4 multisig on devnet** (`@sqds/multisig`, program `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`) holds the retainer. The agent proposes a pro-rata payment as a vault transaction and its proposal (`vaultTransactionCreate` + `proposalCreate` in one transaction, so neither lands alone). Humans approve and execute it. Multisig transaction #1 is a rejected 0-USDC self-test of that path; settlements start at #2.
- **SPL Token**: a 6-decimal test USDC mint, `transferChecked` from the vault's token account to the payee's.
- **SPL Memo**: the payment carries `kept:v1 <mandate>:<period> pay=<amount> sha256=<report hash>`, linking the on-chain payment to the exact report that justified it.
- **Evidence anchors**: every 15 to 20 minutes, and at the first run after each UTC midnight, the agent key signs an SPL Memo `kept:anchor v1 run=<n> head=<sha256>`, the head of a hash chain over every raw CoinGecko response collected so far. `verify --chain` reads these back, so stored responses can't be edited or invented after the fact.
- **Solana DEX venues** (Orca, Meteora, Raydium) are measured alongside CEX venues through CoinGecko tickers and onchain pool data.

## Run it yourself

Requires **Node ≥ 22.13** (Kept uses the built-in `node:sqlite`).

```bash
npm install
cp .env.example .env    # then fill in your keys
```

`.env` (gitignored):
- `COINGECKO_API_KEY`: a Demo or Analyst key. The client detects which root URL the key belongs to. With no key it falls back to the slow public API.
- `ANTHROPIC_API_KEY`, or run `ant auth login` instead: for the investigator.
- `SQUADS_RPC_URL`: optional; defaults to public devnet.

### 1. Run the agent

```bash
scripts/collector.sh start     # starts the collector and the agent loop in the background
scripts/collector.sh status    # last run, run count, errors, last agent actions
```

Two processes run on their own from here:

- **collector** samples CoinGecko every 5 minutes (`data/collector.log`).
- **agent** (`npm run agent`) wakes 90 seconds after each sample. It sends Claude every incident that is new or has run on (within `KEPT_MAX_INVESTIGATIONS_PER_HOUR`, default 4), posts each verdict notice and each loaned-inventory alert, and when a settlement period closes, plans it and proposes the payment in Squads (only with `DRY_RUN=0`, and only if nothing blocks it). Otherwise it posts why not. It also restarts the collector if its heartbeat goes stale. It never passes a human's `--accept-*` flag.

The agent proposes on its own only when `.env` has `DRY_RUN=0` (devnet only; restart with `scripts/collector.sh restart`). The first day Kept collected (10 Dec) is partial, so it settles as thin evidence and waits for a human. 11 Dec is held too: Poloniex's `needs_human` verdicts leave its incidents unresolved under the terms of that day. 12 Dec, the first day under the terms without Poloniex, was the first one the agent could have settled by itself; it was held for thin evidence after the laptop slept (see *Where it stands*).

Notices always go to `data/notices.log`. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`, or `KEPT_WEBHOOK_URL` (a Discord or Slack incoming webhook), in `.env` to receive them in chat. Tokens are listed in `config/tokens.yaml`.

### 2. Score

```bash
npm run score -- kmno-illustrative          # per-venue uptime, outages, payable
npm test                                    # SLA math, grounding verifier, settlement guardrails
```

The mandate lives in `config/mandates/kmno-illustrative.yaml`.

### 3. Investigate

```bash
npm run investigate -- kmno-illustrative                       # the current period: each breach of 30+ minutes
npm run investigate -- kmno-illustrative --period 2026-12-10   # a closed period
npm run brief -- kmno-illustrative --period 2026-12-10         # a held period: Claude drafts the decision a person makes
```

Incidents are cut at period boundaries, as the agent and settlement see them, so each verdict settles its own period. Results are saved under `data/investigations/`, with the trace, facts and rendered notice.

What Claude decided on the live data, and the decision brief it drafted for the first held day, are in [docs/live-runs.md](docs/live-runs.md).

### 4. Settle on devnet

```bash
npm run squads -- setup         # prints an address to fund with devnet SOL at https://faucet.solana.com, then run again
npm run settle -- kmno-illustrative                  # dry run for the latest closed daily period
npm run settle -- kmno-illustrative --from 2026-12-10T19:20:00Z --to 2026-12-10T22:00:00Z   # preview any window (dry run only)
DRY_RUN=0 npm run settle -- kmno-illustrative        # the agent proposes the payment
npm run squads -- approve <index> agent              # refused on chain: the agent has no vote
npm run squads -- approve <index> a
npm run squads -- approve <index> b
npm run squads -- execute <index>                    # payee receives the test USDC
```

### 5. Verify a payment

```bash
npm run verify -- --period 2026-12-10                                  # the report that counts for a day: the one proposed, else the latest
npm run verify -- data/reports/kmno-illustrative/<report>.json           # re-derive the payable amount from the raw responses
npm run verify -- data/reports/kmno-illustrative/<report>.json --chain   # also check published evidence-chain heads and the devnet vault transaction
npm run tamper -- data/reports/kmno-illustrative/<report>.json           # twenty forgeries that recompute score and hash; verify must catch each (held reports too)
```

`verify` takes nothing in a report on trust. It re-hashes the report and every raw CoinGecko response it cites, re-reads each sample from those responses, re-runs the corroboration behind every *excused* verdict, re-scores the period and compares the payable amount, and applies the guardrails to what it re-derived: a day that trips one with no human override is **HELD** (`NOT PAYABLE`, exit 3). With `--chain` it also checks the evidence-chain heads the agent signed on devnet and decodes the Squads vault transaction: the memo must carry the report's hash, and the one transfer must be exactly the payable amount, from the vault to the market maker. `tamper` forges a report twenty ways, each a route to higher pay, and shows `verify` rejecting every copy.

The full list of checks, the evidence chain and the limits are in [docs/verification.md](docs/verification.md).

### 6. Dashboard

```bash
npm run dashboard               # http://localhost:4747
```

## Demo video

**[youtu.be/xZeUBgc2Ndg](https://youtu.be/xZeUBgc2Ndg)** (2:24, narrated). Every figure in it comes from `demo-data/` or the 12 Dec devnet settlement.

| Time | Scene |
|---|---|
| 0:00 | The problem: $670 of bids on MEXC, $165k+ on Binance, same token, same minute |
| 0:24 | Kept checks every venue, every 5 minutes |
| 0:36 | Scored against the mandate: the uptime heatmap |
| 0:47 | A breach over 30 minutes goes to Claude |
| 1:01 | Claude never types a number |
| 1:11 | When Claude can't tell, a person decides (Poloniex) |
| 1:20 | Money moves only when every guardrail holds: 12 Dec held at 75% coverage |
| 1:33 | Claude drafts a decision brief |
| 1:42 | Paid in a Squads multisig on devnet; the agent's own vote refused |
| 2:03 | Nobody has to trust Kept: `verify --chain` and `tamper` |

## Data notes and limits

- CoinGecko's ±2% depth for DEX tickers looks modelled from pool state rather than read from an order book: up and down are nearly symmetric. Kept treats it as CoinGecko's published figure and labels it.
- The effective sampling resolution depends on how often CoinGecko refreshes each ticker (`last_fetch_at`). Samples older than the mandate's `freshness_max_min` count as no evidence, not as a breach.
- **The KMNO mandate's loan wallet is a stand-in.** It is the public Orca KMNO/USDC pool account, a program account and not a person's wallet, chosen because its balance moves all the time. It is not a market maker, and nothing was lent to it. In a real mandate you list the MM's declared loan wallets. The transfers endpoint returns the latest 100 transfers per call, so a wallet as busy as a pool can have gaps between 5-minute runs. An MM loan wallet moves far less often.
- Venues are identified as `exchange:BASE/QUOTE`. When an exchange lists the same pair in several pools, the highest-volume pool keeps the plain id and the others get `#2`, `#3`. CoinGecko tickers carry no pool address, so Kept pins each DEX ticker to a pool by matching its 24h volume against the onchain pools data from the same run. A mandate venue can name its `pool`, and is then scored on that pool whatever rank it has (the KMNO mandate pins Orca KMNO/USDC this way).

## Layout

```
config/            tokens.yaml, mandates/*.yaml
src/collector/     5-minute sampler, ticker normaliser, loan-wallet inventory
src/sla/           rule engine (pure), mandate loader, standard league mandate
src/agent/         agent loop, notifier, Claude investigator, tools, fact registry and verifier
src/settle/        settlement planning, ledger, Squads devnet client
src/server/        dashboard API and page
src/cli/           score, investigate, settle, squads, verify, tamper, export-demo
test/              node:test suites
```

## License

MIT. Data provided by [CoinGecko](https://www.coingecko.com/en/api).
