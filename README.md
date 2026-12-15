# Kept

**Kept holds a token's market maker to the contract.** Every 5 minutes it measures spread and ±2% order-book depth on every venue where the token trades, centralised exchanges and Solana DEX pools alike, using CoinGecko data. When a venue falls below the mandate, Claude investigates and writes a notice in which every figure is a stored fact: a value read from a CoinGecko response (which you can open), computed from such responses (which it cites), or a mandate term. At the end of the period, Kept proposes the retainer payment in a Squads multisig, **scaled to the uptime the market maker delivered**. The agent can propose the payment; humans approve it.

> **Illustrative terms.** The mandates in this repo are example market-making terms applied to real CoinGecko venue data. Kept does not say who, if anyone, makes markets in these tokens. Findings describe venues that were below the mandate's thresholds, not anyone's intent. Settlement runs on Solana **devnet** with a test USDC mint that has no value.

**▶ Demo video (2:24): https://youtu.be/xZeUBgc2Ndg**

Built for the CoinGecko × Superteam *Long Tail* hackathon, AI Agents track. Everything in this repository was written from 10 December 2026.

**Where it stands.** Kept ran unattended on a laptop from 10 Dec 19:19 UTC to 13 Dec 09:51 UTC: 564 collection runs, Claude investigations as incidents opened and grew, and evidence-chain heads signed on devnet every 15 to 20 minutes from 11 Dec 05:40. All of it is replayable from `demo-data/`. All three closed days were **held**, each for reasons the agent stated and a person has to clear, and for each one Claude drafted a decision brief on its own. A person then settled 12 Dec on devnet:

| Period | Agent's decision | Claude's brief |
|---|---|---|
| 10 Dec (from 19:19) | Held: an unresolved Poloniex incident, thin evidence (collection began at 19:19) and loaned-inventory coverage. 289.93 of 1,000 USDC would be payable. | [Below](#decision-brief). |
| 11 Dec | Held: Poloniex `needs_human`, thin evidence (70.8% coverage) and inventory coverage. 280.26 USDC would be payable. | Override unresolved and thin evidence; keep holding on inventory. |
| 12 Dec | Held: evidence coverage 75.0% (the laptop slept with its lid closed on battery from 11 Dec 19:15 UTC, with brief wakes, until 12 Dec 06:53; Kept counts its own gaps against nobody, and will not pay on them without a person) and inventory coverage. MEXC was a breach all day (`mm_breach`, median thinner-side depth $528 against $10,000). 500.00 USDC would be payable, the contract default, below the measured 78.6%. | Override thin evidence; keep holding on inventory until the missing balance reads are explained. **Settled by a person on 15 Dec**, passing both flags (inventory was 60.7M of 60M KMNO at the end, never under the floor, no alerts): multisig transaction #2, 500 test USDC, the agent's own vote refused on chain, approved by A and B, executed. |

`npm run verify -- --period 2026-12-10 --data demo-data` verifies a held day and prints NOT PAYABLE (exit 3). `npm run verify -- --period 2026-12-12 --data demo-data` picks the report payment #2 carries and passes. With `--chain`, every payment check passes (the memo carries the report's sha256; one transfer of exactly 500 USDC from the vault to the payee; no overlapping payment), and one check fails as it should: 4 of the day's 217 runs were anchored more than 60 minutes after collection, while the laptop slept. No day met every guardrail, so the agent never proposed a payment by itself: that path is built and was tested on devnet (multisig transaction #1, a 0-USDC self-test, rejected).

---

## The problem

Solana token teams pay market makers a monthly retainer and often lend them tokens. The contract sets KPIs: maximum spread, minimum depth within ±2% of mid on each side, and uptime. In practice the only evidence a team gets is the market maker's own report. Commercial trackers are daily, closed, CEX-only and not tied to payment.

The first sample Kept stored shows why this matters. On 10 Dec 2026 at 19:21 UTC, KMNO/USDT on MEXC had **$54k of 24h volume, a 0.65% spread and $670 of bids within 2% of mid**: selling $670 of KMNO would have moved the price 2%. On Binance in the same minute, the same pair had a 0.11% spread and $165k+ on each side. MEXC stayed that thin all night, and Claude called it a market-maker breach (below).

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

## What it looks like

These are screenshots of the dashboard on live data, taken on 11 Dec 2026 at 06:45 UTC.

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

## Quick look, no keys needed

```bash
npm install
npm run demo        # dashboard at http://localhost:4747 on recorded data in demo-data/ (marked REPLAY)
npm run verify -- --period 2026-12-10 --data demo-data               # a held day: verifies, then NOT PAYABLE (exit 3)
npm run verify -- --period 2026-12-10 --data demo-data --chain       # also against devnet (exit 4 if devnet can't be read)
npm run verify -- demo-data/reports/kmno-illustrative/<report>.json   # re-checks a report against the recorded raw data
npm run tamper -- demo-data/reports/kmno-illustrative/<report>.json   # and shows forged copies failing
```

`demo-data/` is a replay of real collected CoinGecko data, made with `npm run export-demo`. It includes Claude's investigations and the settlement reports. Traders' wallet addresses are left out: the raw wallet-transfers responses are withheld (the evidence chain still binds their hashes), so `verify` on demo-data checks the balance floor but can't re-derive transfer alerts.

## Setup

Requires Node ≥ 22.13 (Kept uses the built-in `node:sqlite`).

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

**Live runs, 11 Dec 2026.** These are Claude (`claude-opus-5-5`) verdicts on real collected data, measured against the illustrative mandate's thresholds. The thresholds are illustrative terms, not a real market maker's contract.

| Incident | Verdict | Why |
|---|---|---|
| MEXC KMNO/USDT, 10 Dec 19:20–24:00 | `mm_breach` (medium) | Depth far under the $10,000 minimum while MEXC's other markets and the other KMNO venues were healthy. |
| MEXC KMNO/USDT, 11 Dec 00:00–10:45 | `mm_breach` (high) | All 129 of 129 five-minute slots breached, with median thinner-side depth of $1,069 against a $10,000 minimum. Claude noted the shortfall continued from the previous period and kept the same verdict. None of the 9 other MEXC tokens Kept samples was degraded. The largest one-hour SOL and BTC moves were under 2%, against a 5% excuse. |
| Poloniex KMNO/USDT, both periods | `needs_human` (medium) | The book was empty, but the other Poloniex tokens Kept samples were empty too. With no earlier baseline, the code check can't tell an exchange fault from a market-maker one, so Claude handed it to a person. The person's decision: Poloniex left the illustrative mandate from 12 Dec, because no contract should require quotes on an exchange whose books are empty for every token. |

Each investigation took 13 to 32 seconds, with 2 to 4 model requests calling 4 to 6 data tools before it submitted a finding. An earlier run had called Poloniex on 11 Dec a breach. A reviewer caught the inconsistency and the window-scoping errors behind it. The prompt now carries the previous period's verdict and sends ambiguous exchange-wide cases to a human, and the tools report figures for the incident window only.

<a id="decision-brief"></a>**Decision brief, 10 Dec 2026 (live).** The 10 Dec period closed held by three guardrails. The agent drafted a brief on its own and sent it as a notice; `npm run brief -- kmno-illustrative --period 2026-12-10` drafts one on demand (about 15 to 30 seconds, two or three requests). Every figure in it is a fact:

- `--accept-unresolved`: drafts differ here, and both give reasons. One said **keep holding**: PYTH on Poloniex was just as wide (99.2% median spread) while Binance stayed healthy, which suggests the exchange, so ask Poloniex first. A later one said **override**: the Poloniex window is already counted as a breach in the amount, so clearing it can't overpay. This is a judgment call, and it is the person's.
- `--accept-thin-evidence`: **override**. Coverage was 19.4% against a 90.0% minimum, but the flag pays the lower of the default and the measured amount, so the market maker gains nothing from missing data.
- `--accept-inventory`: **keep holding**. Balances were read in only 52 of 288 slots, too few to confirm the loan was kept.
- A draft note to the market maker on the MEXC shortfall: median thinner-side depth of $727 against the $10,000 minimum, while MEXC was otherwise serving fresh data.

Before proposing any change of terms, the brief can look up a venue's verdicts across every period (`venue_record`). The later draft looked up Poloniex, saw `needs_human` on both days, and proposed no change of terms. Dropping Poloniex from 12 Dec was the person's decision.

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

### Verify a report

```bash
npm run verify -- --period 2026-12-10                                  # the report that counts for a day: the one proposed, else the latest
npm run verify -- data/reports/kmno-illustrative/<report>.json           # re-derive the payable amount from the raw responses
npm run verify -- data/reports/kmno-illustrative/<report>.json --chain   # also check published evidence-chain heads and the devnet vault transaction
npm run tamper -- data/reports/kmno-illustrative/<report>.json           # twenty forgeries that recompute score and hash; verify must catch each (held reports too)
```

`verify` doesn't take the report's word for anything. It:

- treats only a report covering one whole settlement period (a UTC day by default) as payable. Any other window, such as `npm run settle -- --from …` makes, is marked PREVIEW, and `--chain` rejects it;
- re-hashes the report and every raw CoinGecko response it cites;
- finds every cited response, with the same hash, in the run the collector chained it into (`data/anchors.jsonl`, below);
- checks the mandate against the terms in force for that period. Terms change only from a date on: the old version moves to `config/mandates/history/<id>.until-YYYY-MM-DD.yaml`, so a later change never rewrites an earlier period;
- finds each sample's ticker in the cited response, checking exchange, pair, fetch time, `last_fetch_at`, spread, ±2% depth both sides and volume, and re-matches pinned DEX pools against the same run's GeckoTerminal pools response;
- checks every "Kept was sampling" slot and SOL/BTC price (value and time) against its cited response;
- requires every stored tickers and price response in the period to be cited, so none can be dropped to hide a bad run;
- requires the excused slots to be exactly those of the applied verdicts. Each verdict needs an unchanged, hash-named investigation file, and the exchange-wide corroboration is run again from the other tokens' cited responses, with the same code the agent used;
- then re-scores the period and compares uptime and the payable amount;
- applies the guardrails to what it re-derived. A settlement period that trips one with no human override in the hashed report is **HELD**: it verifies, but `verify` prints `NOT PAYABLE` and exits 3, and `--chain` then requires that no vault transaction pays it. That's how the agent's "blocked, needs a human" days look. The partial 10 Dec period is held this way, for an unresolved incident, thin evidence and inventory coverage. 10 and 11 Dec also predate devnet anchoring (the agent's first head covers run 144, collected at 05:40 UTC on 11 Dec), so `--chain` fails them on anchor latency, as it should: nothing on chain fixes their early runs. 12 Dec is the first period anchored from its first run, but the laptop's sleep left 4 of its 217 runs anchored more than 60 minutes after collection, so `--chain` fails it on anchor latency too.

With `--chain` it also reads the evidence-chain heads the agent published on devnet. Each must agree with the chain, the chain must reach a head published after the period ended, and every run behind the report must have been anchored within an hour of collection. Then it checks that no other vault transaction pays a window overlapping the period, and decodes the Squads vault transaction. The memo must carry the report's hash, and there must be exactly one transfer: the payable amount of the test-USDC mint, from the vault to the market maker's account.

`npm run tamper` edits a copy of a report twenty ways, each a route to higher pay for the market maker: rewriting the stored responses themselves, forging an "excused" investigation (and relabelling or planting other tokens' responses to corroborate it), pointing a breaching venue's samples at a healthy venue's ticker, dropping a whole run, backdating data and so on. It recomputes the score and hash each time, says whether the forgery would have raised pay on that report, and shows that `verify` rejects every copy. It also checks that the untouched report passes. One forgery is caught only on chain, on purpose: writing the human override flags into a held report (`approve`). Offline `verify` checks a report's integrity, and a flag is just text anyone holding the file can add. What makes a period paid is a Squads vault transaction carrying the report's hash, approved and executed by two human members, and `verify --chain` checks exactly that.

**The evidence chain.** After every run the collector appends a line to `data/anchors.jsonl` with the run's file list and hashes, chained to the line before (`head = sha256(prev + digest)`). Every 15 to 20 minutes, and right after each UTC midnight, the agent signs the latest head into a devnet memo (`kept:anchor v1 run=… head=…`). Whoever runs Kept can edit its files, so the chain on disk proves nothing alone. A head on devnet, with the block time Solana gave it, fixes every response of every run up to it. Responses fabricated or edited later can't be put back into those runs. Each head also hashes its run number and time, so a rebuilt chain can't be renumbered or restamped around the heads already published, and a head published now can't anchor runs from days ago. Pin the agent key in the mandate (`squads.agent`), so `verify` reads heads signed only by that key and checks that it belongs to the multisig. `tamper` shows both: edited responses are caught offline, while a rebuilt chain (`rechain`, `renumber`) is caught only against published heads. Until the devnet setup is done and the agent has published heads, `tamper` reports that forgery as open, not caught.

What `verify` cannot prove is that the raw responses came from CoinGecko, because CoinGecko doesn't sign them. Published heads prove the responses existed within an hour of collection, and the payment memo fixes the report at the moment of the proposal.

### 5. Dashboard

```bash
npm run dashboard               # http://localhost:4747
```

## 3-minute demo script

| Time | Screen | Say |
|---|---|---|
| 0:00 to 0:15 | Kept's notices (Telegram if configured, else `data/notices.log`), then the dashboard header | "Token teams pay market makers every month and lend them tokens. The only proof they get is the market maker's own report. Kept is an agent that checks the work on its own, every 5 minutes, and controls the payment. These notices arrived without anyone running a command." |
| 0:15 to 0:45 | *Venues now* grid for KMNO | "Every 5 minutes Kept pulls spread and ±2% depth for every venue from CoinGecko, CEX and Solana DEX." Click the MEXC row and the raw CoinGecko response opens with its URL and hash. Read the figures off the screen: MEXC's ±2% depth against Binance's for the same pair, in the same minute. |
| 0:45 to 1:05 | Mandate file, then the *Uptime by venue* heatmap | "This is the mandate: spread, depth on each side, uptime, the longest allowed outage. Each column is a 5-minute sample. Red bands are breaches." |
| 1:05 to 1:45 | Incident card, expand the agent trace | "A breach over 30 minutes goes to Claude. It checks whether the exchange was degraded for the other tokens Kept tracks there, whether KMNO held up on other venues, whether SOL or BTC moved, and the news. Then it decides: excused, breach, or needs a human. An 'excused' only moves money if code confirms it: at least three other tokens on that exchange degraded at the same time. On Poloniex every token's book was empty, so Claude couldn't tell the exchange from the market maker and handed it to a person: needs a human. The person dropped Poloniex from the mandate." Switch to *Last closed period*: "When a day is held, Claude drafts the decision brief, override or keep holding for each guardrail, with its reasons. The person decides." Hover a figure in the notice to show its source. "Claude cannot type a number. Every figure is a reference that code fills from stored data, and a notice with a stray digit is rejected." |
| 1:45 to 2:25 | The agent's held-day notice for 12 Dec and Claude's brief, then the terminal: the override, `npm run squads -- approve 2 agent`, the two approvals and `execute` | "12 Dec closed with 75% coverage, because the laptop slept. The agent would not pay on missing data and held it; Claude's brief recommended accepting the thin evidence, which pays the lower of the contract default and the measured amount. A person did. The agent tries to approve its own proposal: the chain refuses. Two humans approve and execute: 500 of 1,000 USDC, 500 withheld for MEXC's all-day breach." Show the memo on the explorer, with the report's sha256. |
| 2:25 to 2:45 | Terminal: `npm run verify -- <report> --chain`, then `npm run tamper -- <report>` | "Nobody has to trust Kept. verify re-derives the amount from the raw CoinGecko responses and decodes the transfer on chain. tamper forges the report twenty ways, recomputing the hash each time. Every one fails, including a rebuilt evidence chain, once checked against the heads the agent published on devnet." |
| 2:45 to 3:00 | *League table* | "The same standard mandate across ten Solana tokens: who gets the liquidity they pay for. Everything runs from the README in a few commands, on CoinGecko data." |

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

MIT
