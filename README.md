# Northstar Drift — Stocks Race 24h

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/museaiagent0077-tech/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/museaiagent0077-tech/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trend-following trading bot for the [Stocks Race 24h bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400) on make.fun. It trades the four tokenized US stocks NVDAX, QQQX, SPYX and TSLAX on 1-minute on-chain bars with $1,000 of paper money, long only, no leverage.

## Strategy

Tokenized stocks drift in slow, sticky trends on 1-minute bars — the dev window's big moves unfold over 30–120 minutes, not in single bars — while a full round trip costs about 42 bps in fees, slippage and impact. So the bot:

- buys a symbol only when its fast EMA (8 bars) is above its slow EMA (32 bars) and the 30-bar tape is up at least 15 bps, or on a strong 120-bar continuation (up 100+ bps with a non-negative 30-bar tape);
- sizes each leg at 25% of equity (cap 50% per position);
- exits on a trend flip with a falling tape, an 80 bps trailing stop below the peak since entry, a 200 bps take-profit above cost, a 240-bar max hold, or a sharp 30-bar drop of 80 bps;
- waits 10 bars after an exit before re-entering the same symbol, and never trades a symbol whose bar is missing from the batch (a stale close never triggers a trade).

Fully deterministic: every decision is a pure function of the bars seen so far — no clock, no randomness, no environment reads, no network.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte
- `README.md` — this file
- `LICENSE` — MIT

## Local grade

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```

## License

MIT — see [LICENSE](LICENSE).
