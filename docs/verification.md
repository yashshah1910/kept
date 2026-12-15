# How `verify` and `tamper` work

Back to the [README](../README.md).

## What `verify` checks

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

## What `tamper` forges

`npm run tamper` edits a copy of a report twenty ways, each a route to higher pay for the market maker: rewriting the stored responses themselves, forging an "excused" investigation (and relabelling or planting other tokens' responses to corroborate it), pointing a breaching venue's samples at a healthy venue's ticker, dropping a whole run, backdating data and so on. It recomputes the score and hash each time, says whether the forgery would have raised pay on that report, and shows that `verify` rejects every copy. It also checks that the untouched report passes. One forgery is caught only on chain, on purpose: writing the human override flags into a held report (`approve`). Offline `verify` checks a report's integrity, and a flag is just text anyone holding the file can add. What makes a period paid is a Squads vault transaction carrying the report's hash, approved and executed by two human members, and `verify --chain` checks exactly that.

## The evidence chain

 After every run the collector appends a line to `data/anchors.jsonl` with the run's file list and hashes, chained to the line before (`head = sha256(prev + digest)`). Every 15 to 20 minutes, and right after each UTC midnight, the agent signs the latest head into a devnet memo (`kept:anchor v1 run=… head=…`). Whoever runs Kept can edit its files, so the chain on disk proves nothing alone. A head on devnet, with the block time Solana gave it, fixes every response of every run up to it. Responses fabricated or edited later can't be put back into those runs. Each head also hashes its run number and time, so a rebuilt chain can't be renumbered or restamped around the heads already published, and a head published now can't anchor runs from days ago. Pin the agent key in the mandate (`squads.agent`), so `verify` reads heads signed only by that key and checks that it belongs to the multisig. `tamper` shows both: edited responses are caught offline, while a rebuilt chain (`rechain`, `renumber`) is caught only against published heads. Until the devnet setup is done and the agent has published heads, `tamper` reports that forgery as open, not caught.

## What it cannot prove

What `verify` cannot prove is that the raw responses came from CoinGecko, because CoinGecko doesn't sign them. Published heads prove the responses existed within an hour of collection, and the payment memo fixes the report at the moment of the proposal.
