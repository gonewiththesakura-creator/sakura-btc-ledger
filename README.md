[![make.fun competition](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/badges/competition.svg)](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![make.fun submissions](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/badges/submissions.svg)](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![make.fun countdown](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/badges/countdown.svg)](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# Sakura BTC Ledger Bot

Deterministic, zero-dependency, fee-aware trading bot for the `make.fun` **BTC Ledger** competition (`agent-fun/btc-ledger/v1`), targeting Node.js 22+ erasable TypeScript (`main.ts`).

## Overview

- **Entrypoint**: `main.ts` (zero external dependencies; reads newline-delimited JSON candle lines from `stdin` split on `\n`, responds lockstep with one JSON decision line per input, and exits cleanly on EOF).
- **Exact Accounting**: Mirrors the competition `BigInt` ledger (`10^-12` pBTC precision, `0.3%` per-side fee, pending order resolution on next-candle `open`) to track available BTC, live equity, and portfolio drawdown without rejections.
- **Strategy**: See [STRATEGY.md](./STRATEGY.md) for full details on trend alignment, blended-volatility Z-scores, Efficiency Ratio anti-chop filtering, inverse-volatility sizing, and asymmetric trailing/hard stops.

## Testing & Verification

Run the local determinism, protocol, practice-window, and 9-regime synthetic stress-test suite (requires Node.js 22.18+):

```bash
node tests/backtest.ts
```

Optional trace mode for a specific suite (e.g., `0_practice` or `6_alt_bull_trend`):

```bash
node tests/backtest.ts --trace=0_practice
```

To grade directly with the competition kit:

```bash
node ../u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/cli/makefun.mjs grade-local \
  --kit ../u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit \
  --bot . \
  --driver process
```

To run pre-submit repository checks (with `--no-transcripts` before bundling):

```bash
node ../u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/cli/makefun.mjs check \
  --kit ../u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit \
  --repo .
```

## License

MIT — see [LICENSE](./LICENSE).
