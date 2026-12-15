# Live runs

Claude (`claude-opus-5-5`) verdicts and decision briefs on real collected CoinGecko data, 10 and 11 Dec 2026, measured against the illustrative mandate's thresholds (example terms, not a real market maker's contract). Back to the [README](../README.md).

## Investigations

| Incident | Verdict | Why |
|---|---|---|
| MEXC KMNO/USDT, 10 Dec 19:20–24:00 | `mm_breach` (medium) | Depth far under the $10,000 minimum while MEXC's other markets and the other KMNO venues were healthy. |
| MEXC KMNO/USDT, 11 Dec 00:00–10:45 | `mm_breach` (high) | All 129 of 129 five-minute slots breached, with median thinner-side depth of $1,069 against a $10,000 minimum. Claude noted the shortfall continued from the previous period and kept the same verdict. None of the 9 other MEXC tokens Kept samples was degraded. The largest one-hour SOL and BTC moves were under 2%, against a 5% excuse. |
| Poloniex KMNO/USDT, both periods | `needs_human` (medium) | The book was empty, but the other Poloniex tokens Kept samples were empty too. With no earlier baseline, the code check can't tell an exchange fault from a market-maker one, so Claude handed it to a person. The person's decision: Poloniex left the illustrative mandate from 12 Dec, because no contract should require quotes on an exchange whose books are empty for every token. |

Each investigation took 13 to 32 seconds, with 2 to 4 model requests calling 4 to 6 data tools before it submitted a finding. An earlier run had called Poloniex on 11 Dec a breach. A reviewer caught the inconsistency and the window-scoping errors behind it. The prompt now carries the previous period's verdict and sends ambiguous exchange-wide cases to a human, and the tools report figures for the incident window only.

## Decision brief, 10 Dec 2026

<a id="decision-brief"></a> The 10 Dec period closed held by three guardrails. The agent drafted a brief on its own and sent it as a notice; `npm run brief -- kmno-illustrative --period 2026-12-10` drafts one on demand (about 15 to 30 seconds, two or three requests). Every figure in it is a fact:

- `--accept-unresolved`: drafts differ here, and both give reasons. One said **keep holding**: PYTH on Poloniex was just as wide (99.2% median spread) while Binance stayed healthy, which suggests the exchange, so ask Poloniex first. A later one said **override**: the Poloniex window is already counted as a breach in the amount, so clearing it can't overpay. This is a judgment call, and it is the person's.
- `--accept-thin-evidence`: **override**. Coverage was 19.4% against a 90.0% minimum, but the flag pays the lower of the default and the measured amount, so the market maker gains nothing from missing data.
- `--accept-inventory`: **keep holding**. Balances were read in only 52 of 288 slots, too few to confirm the loan was kept.
- A draft note to the market maker on the MEXC shortfall: median thinner-side depth of $727 against the $10,000 minimum, while MEXC was otherwise serving fresh data.

Before proposing any change of terms, the brief can look up a venue's verdicts across every period (`venue_record`). The later draft looked up Poloniex, saw `needs_human` on both days, and proposed no change of terms. Dropping Poloniex from 12 Dec was the person's decision.
