# Sakura BTC Ledger Strategy

## Objective & Structural Constraints

The competition ranks entries on exact integer score:

$$\text{score} = \left\lfloor F \times \left(1 - D_{\max}\right) \right\rfloor \text{ pBTC}$$

where $F$ is final BTC after closing remaining positions (at a 0.3% per-side fee, ~0.6% round-trip), and $D_{\max} = \max_t (\text{peak}_t - e_t) / \text{peak}_t$ over the 288-step (72-hour, 15-minute candle) equity curve. Every entry must execute at least 1 filled trade of its own (`20%..100%` of total holdings) to qualify for prizes.

Because $D_{\max}$ penalizes final BTC multiplicatively—and 15-minute DEX pool returns have ~0.21%–0.35% mean absolute move, well below the 0.60% round-trip fee—naive single-bar momentum bleeds heavily in fees and drawdown. The strategy is therefore built around three pillars:

1. **Exact BigInt Mirror Ledger & Zero-Rejection Order Accounting**
   - `LedgerMirror` reproduces `sim/btc-ledger/ledger.ts` integer arithmetic (`10^-12` pBTC and asset unit scaling, `afterFee(x) = (x * 9970n) / 10000n`, `value(q, p) = (q * p) / 10^12`).
   - Tracks pending buy/sell orders (`expectedT = t + 15m`), resolves fills on the exact next candle open, drops expired orders if a candle step was skipped, computes conservative live equity $E$, available BTC, peak equity, and real-time drawdown ratio.
   - Prevents `insufficient_btc`, `no_position`, `zero_qty`, and `after_end` rejections.

2. **Multi-Horizon Trend, Z-Score & Anti-Chop Entry Gate**
   An asset (`ETH`, `SOL`, or `RAY`) qualifies for entry only when:
   - **Trend Alignment**: `close > emaFast(10) > emaMed(24)` with rising medium EMA (`emaMed > emaMed[t-8] * 1.0005`), positive 1h follow-through (`r4 > +0.15%`), and no sharp current-bar reversal (`r1 >= -0.3%`).
   - **Fee-Clearing Volatility-Normalized Momentum**: Uses a blended volatility estimator `effVol = max(0.0026, 0.5 * vol24 + 0.5 * vol48)` so quiet chop lulls do not inflate Z-scores. Requires `r16 >= 1.4%` or `r24 >= 2.0%` AND `z16 >= 1.25` AND `z24 >= 1.22`.
   - **Kaufman Efficiency Ratio (ER) Anti-Chop Filter**: Requires `ER(16) >= 0.30`, `ER(24) >= 0.25`, and `ER(36) >= 0.22` (unless breaking 48-bar highs with `ER(24) >= 0.30`), plus an intrabar `high/low` spread check (`avgSpread <= 2.8%` unless `ER(24) >= 0.36`).
   - **Breakout Proximity without Exhaustion**: Price must hold near 6-hour highs (`close >= 0.992 * maxClose(24)`) without being overextended (`close / emaFast - 1 <= 2.8%`).

3. **Inverse-Volatility Sizing, Asymmetric Exits & Drawdown Circuit Breakers**
   - **Sizing**: Scales inversely with `effVol` (`24%..36%` base, up to `40%` when `conv >= 1.55` and `emaMed > emaSlow`, capped at `28%` before `emaMed > emaSlow` and `24%` when portfolio drawdown exceeds `1.2%`). Total portfolio alt exposure is capped at `90%` (`55%` when drawdown exceeds `1.5%`), pausing new entries above `3.0%` drawdown.
   - **Exits**:
     - Volatility-scaled hard stop (`1.6%..2.4%`, `4.4 * vol24`).
     - Trend-conditional trailing stop from peak close since entry (`2.2%..3.2%` when `emaFast > emaMed * 0.9985 && emaMed > emaSlow`, tightening to `1.6%` when short trend weakens or `2.1%` above `+7%` gain).
     - Multi-bar flash-crash guard (`r1 <= -2.2%` or `r2 <= -2.6%` below `emaFast`), macro break (`emaFast < emaMed && r12 <= -1.0%`), early reversal cut (`peakGain < 2% && retFromEntry < 0 && emaFast < emaMed && r8 <= -0.8%`), failed-breakout cut (`barsHeld >= 16 && retFromEntry < -0.6% && r4 < -0.3%`), and stale-position exit (`barsHeld >= 28 && retFromEntry < 0.4% && emaFast < emaMed`).
     - 6-bar cooldown after closing a position to prevent whipsaw re-entries.
   - **Minimum-1-Trade Eligibility Fallback**: If `filledTrades === 0` by late window (`step >= 281`), executes a minimal `20%` tactical probe and exits at the next candle, keeping worst-case fee drag near `~0.12%` in relentless bear markets.

## Practice & Stress-Test Results

Evaluated via `tests/backtest.ts` (exact BigInt ledger mirror + lockstep protocol) and `makefun grade-local --driver process`:

| Suite | Score (BTC) | Final (BTC) | Max DD | Trades |
|---|---:|---:|---:|---:|
| `0_practice` (frozen 288-step dev) | `1.007450` | `1.024554` | `1.67%` | `9` |
| `baselines/momentum` (practice) | `0.620892` | `0.787967` | `21.20%` | `440` |
| `1_bear_bleed` (synthetic) | `0.989089` | `1.004369` | `1.52%` | `3` |
| `2_sideways_chop` (synthetic) | `0.965654` | `0.989796` | `2.44%` | `10` |
| `3_early_flash_crash` (synthetic) | `1.089849` | `1.100105` | `0.93%` | `7` |
| `4_late_flash_crash` (synthetic) | `1.029788` | `1.052006` | `2.11%` | `4` |
| `5_single_alt_breakout` (synthetic) | `1.070451` | `1.086041` | `1.44%` | `8` |
| `6_alt_bull_trend` (synthetic) | `1.110110` | `1.120143` | `0.90%` | `8` |
| `7_two_wave_pump_dump` (synthetic) | `1.076236` | `1.099836` | `2.15%` | `10` |
| `8_sparse_gaps_regime` (synthetic) | `1.017482` | `1.030566` | `1.27%` | `9` |
| `9_pure_crash` (synthetic) | `0.997989` | `0.998994` | `0.10%` | `2` |
