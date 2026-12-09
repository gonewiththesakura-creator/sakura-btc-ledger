/**
 * Sakura BTC Ledger Trading Bot (agent-fun/btc-ledger/v2)
 *
 * Deterministic, zero-dependency, fee-aware adaptive trend & relative-strength bot
 * with an exact BigInt mirror ledger and portfolio drawdown defense.
 *
 * Compatible with Node.js 22+ erasable TypeScript.
 */

const QTY_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const TOTAL_STEPS_HINT = 288;

const HOLD = { action: 'hold' } as const;

type Side = 'buy' | 'sell';

interface PendingOrder {
  asset: string;
  side: Side;
  amount: bigint; // spend in pBTC for buy, qty in 10^-12 units for sell
  t: number; // decision timestamp
  expectedT: number; // t + STEP_MS
}

interface PositionMeta {
  entryPrice: number;
  peakClose: number;
  barsHeld: number;
  isProbe: boolean;
}

interface AssetSeries {
  closes: number[];
  opens: number[];
  highs: number[];
  lows: number[];
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  emaMedHist: number[];
  lastT: number;
  cooldownUntilStep: number;
}

const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;

/** Exact mirror of the competition LedgerEngine state + equity drawdown tracker. */
class LedgerMirror {
  btc: bigint = START_PBTC;
  readonly qty = new Map<string, bigint>();
  readonly latest = new Map<string, bigint>();
  readonly meta = new Map<string, PositionMeta>();
  pending: PendingOrder[] = [];
  filledTrades = 0;
  lastStepT: number | null = null;
  firstStepT: number | null = null;
  peakEquity: bigint = START_PBTC;
  worstKeepNum = 1n;
  worstKeepDen = 1n;

  onNewStep(t: number): void {
    if (this.firstStepT === null) this.firstStepT = t;
    if (this.lastStepT !== null && t !== this.lastStepT) {
      // Previous step ended; snapshot equity curve point as LedgerEngine does at step end.
      const e = this.equityConservative();
      if (e > this.peakEquity) this.peakEquity = e;
      if (e * this.worstKeepDen < this.worstKeepNum * this.peakEquity) {
        this.worstKeepNum = e;
        this.worstKeepDen = this.peakEquity;
      }
      // Drop any pending orders whose expectedT < t (skipped BTC candle or missed asset candle).
      this.pending = this.pending.filter((p) => p.expectedT >= t);
    }
    this.lastStepT = t;
  }

  /** Resolves a pending order for `asset` at step `t` with opening price `open`. */
  resolveForAsset(asset: string, t: number, open: bigint, series: AssetSeries | undefined): void {
    const remaining: PendingOrder[] = [];
    for (const p of this.pending) {
      if (p.asset === asset && p.expectedT === t) {
        if (p.side === 'buy') {
          const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
          if (q > 0n) {
            this.btc -= p.amount;
            const prevQ = this.qty.get(asset) ?? 0n;
            this.qty.set(asset, prevQ + q);
            this.filledTrades += 1;
            const openNum = Number(open);
            const curMeta = this.meta.get(asset);
            const isProbe = this.filledTrades === 1 && this.currentStepIndex(t) >= TOTAL_STEPS_HINT - 7;
            if (!curMeta || prevQ === 0n) {
              this.meta.set(asset, { entryPrice: openNum, peakClose: openNum, barsHeld: 0, isProbe });
            } else {
              const prevVal = Number(prevQ) * curMeta.entryPrice;
              const newVal = Number(q) * openNum;
              curMeta.entryPrice = (prevVal + newVal) / Number(prevQ + q);
              if (openNum > curMeta.peakClose) curMeta.peakClose = openNum;
            }
          }
        } else {
          const prevQ = this.qty.get(asset) ?? 0n;
          const sellQ = p.amount >= prevQ ? prevQ : p.amount;
          if (sellQ > 0n) {
            const gross = valueOf(sellQ, open);
            const proceeds = afterFee(gross);
            this.btc += proceeds;
            const newQ = prevQ - sellQ;
            this.qty.set(asset, newQ);
            this.filledTrades += 1;
            if (newQ === 0n) {
              this.meta.delete(asset);
              if (series) series.cooldownUntilStep = this.currentStepIndex(t) + 6;
            }
          }
        }
      } else if (p.expectedT >= t) {
        remaining.push(p);
      }
    }
    this.pending = remaining;
  }

  equityConservative(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) {
      if (q > 0n) {
        const p = this.latest.get(a);
        if (p !== undefined) e += valueOf(q, p);
      }
    }
    return e;
  }

  availableBtc(currentT: number): bigint {
    let waitingBuy = 0n;
    for (const p of this.pending) {
      if (p.side === 'buy' && p.t <= currentT) waitingBuy += p.amount;
    }
    return this.btc > waitingBuy ? this.btc - waitingBuy : 0n;
  }

  hasUnresolvedPendingFromPrevStep(currentT: number): boolean {
    return this.pending.some((p) => p.t < currentT);
  }

  hasPendingFor(asset: string): boolean {
    return this.pending.some((p) => p.asset === asset);
  }

  currentStepIndex(t: number): number {
    if (this.firstStepT === null) return 0;
    return Math.round((t - this.firstStepT) / STEP_MS);
  }

  currentDrawdownRatio(): number {
    const e = Number(this.equityConservative());
    const p = Number(this.peakEquity);
    if (p <= 0) return 0;
    return Math.max(0, 1 - e / p);
  }

  totalPositionValue(): bigint {
    let sum = 0n;
    for (const [a, q] of this.qty) {
      if (q > 0n) {
        const p = this.latest.get(a);
        if (p !== undefined) sum += valueOf(q, p);
      }
    }
    return sum;
  }

  queueBuy(asset: string, pct: number, t: number): boolean {
    const want = (this.equityConservative() * BigInt(pct)) / 100n;
    if (want <= 0n || want > this.availableBtc(t)) return false;
    this.pending.push({ asset, side: 'buy', amount: want, t, expectedT: t + STEP_MS });
    return true;
  }

  queueSell(asset: string, pct: number, t: number, closePrice: bigint): boolean {
    const qHeld = this.qty.get(asset) ?? 0n;
    if (qHeld <= 0n) return false;
    const want = (this.equityConservative() * BigInt(pct)) / 100n;
    const qSell = (want * QTY_PER_UNIT) / closePrice;
    if (qSell <= 0n) return false;
    this.pending.push({
      asset,
      side: 'sell',
      amount: qSell >= qHeld ? qHeld : qSell,
      t,
      expectedT: t + STEP_MS,
    });
    return true;
  }
}

const mirror = new LedgerMirror();
const seriesMap = new Map<string, AssetSeries>();

function updateSeries(asset: string, t: number, o: number, h: number, l: number, c: number): AssetSeries {
  let s = seriesMap.get(asset);
  if (!s) {
    s = {
      closes: [c],
      opens: [o],
      highs: [h],
      lows: [l],
      emaFast: c,
      emaMed: c,
      emaSlow: c,
      emaMedHist: [c],
      lastT: t,
      cooldownUntilStep: -1,
    };
    seriesMap.set(asset, s);
    return s;
  }
  s.closes.push(c);
  s.opens.push(o);
  s.highs.push(h);
  s.lows.push(l);
  s.emaFast = s.emaFast + (2 / (10 + 1)) * (c - s.emaFast);
  s.emaMed = s.emaMed + (2 / (24 + 1)) * (c - s.emaMed);
  s.emaSlow = s.emaSlow + (2 / (48 + 1)) * (c - s.emaSlow);
  s.emaMedHist.push(s.emaMed);
  s.lastT = t;
  return s;
}

function retN(closes: readonly number[], n: number): number {
  const len = closes.length;
  if (len <= n) return 0;
  const prev = closes[len - 1 - n]!;
  return prev > 0 ? (closes[len - 1]! - prev) / prev : 0;
}

function maxCloseN(closes: readonly number[], n: number): number {
  const len = closes.length;
  const start = Math.max(0, len - n);
  let m = closes[start]!;
  for (let i = start + 1; i < len; i++) {
    if (closes[i]! > m) m = closes[i]!;
  }
  return m;
}

function efficiencyRatio(closes: readonly number[], n: number): number {
  const len = closes.length;
  if (len <= n) return 0;
  const net = Math.abs(closes[len - 1]! - closes[len - 1 - n]!);
  let sumAbs = 0;
  for (let i = len - n; i < len; i++) {
    sumAbs += Math.abs(closes[i]! - closes[i - 1]!);
  }
  return sumAbs > 0 ? net / sumAbs : 0;
}

function realizedVol(closes: readonly number[], n: number): number {
  const len = closes.length;
  if (len <= n) return 0.003;
  let sq = 0;
  for (let i = len - n; i < len; i++) {
    const r = (closes[i]! - closes[i - 1]!) / closes[i - 1]!;
    sq += r * r;
  }
  return Math.max(0.0015, Math.sqrt(sq / n));
}

function avgSpread(s: AssetSeries, n: number): number {
  const len = s.closes.length;
  const count = Math.min(n, len);
  let sum = 0;
  for (let i = len - count; i < len; i++) {
    sum += (s.highs[i]! - s.lows[i]!) / s.closes[i]!;
  }
  return sum / count;
}

function computeConviction(s: AssetSeries, stepIdx: number): { conv: number; vol24: number } {
  const n = s.closes.length;
  if (n < 28 || stepIdx < s.cooldownUntilStep) return { conv: -1, vol24: 0.004 };

  const c = s.closes[n - 1]!;
  const r1 = retN(s.closes, 1);
  const r4 = retN(s.closes, 4);
  const r16 = retN(s.closes, 16);
  const r24 = retN(s.closes, 24);
  const er16 = efficiencyRatio(s.closes, 16);
  const er24 = efficiencyRatio(s.closes, 24);
  const er36 = efficiencyRatio(s.closes, Math.min(36, n - 1));
  const vol24 = realizedVol(s.closes, 24);
  const vol48 = realizedVol(s.closes, Math.min(48, n - 1));
  const effVol = Math.max(0.0026, 0.5 * vol24 + 0.5 * vol48);
  const hi24 = maxCloseN(s.closes, 24);
  const hi48 = maxCloseN(s.closes, Math.min(48, n));
  const spr = avgSpread(s, 8);

  // Require positive medium-term EMA slope so we don't buy dead-cat bounces in bear bleeds
  const emaMedPrev = s.emaMedHist[Math.max(0, s.emaMedHist.length - 1 - 8)]!;
  if (s.emaMed <= emaMedPrev * 1.0005) return { conv: -1, vol24: effVol };

  // Structural trend alignment
  if (c <= s.emaFast || s.emaFast <= s.emaMed) return { conv: -1, vol24: effVol };
  if (r1 < -0.003 || r4 <= 0.0015) return { conv: -1, vol24: effVol };

  // Volatility-normalized return (Z-score using blended vol) + fee-clearing return
  const z16 = r16 / (effVol * 4);
  const z24 = r24 / (effVol * Math.sqrt(24));

  const clearsFee = r16 >= 0.014 || r24 >= 0.020;
  const strongZ = z16 >= 1.25 && z24 >= 1.22;
  if (!clearsFee || !strongZ) return { conv: -1, vol24: effVol };

  // Anti-chop directional efficiency & macro-regime gate
  if (er16 < 0.30 || er24 < 0.25) return { conv: -1, vol24: effVol };
  if (n >= 36 && er36 < 0.22 && !(c >= hi48 * 0.996 && er24 >= 0.30)) return { conv: -1, vol24: effVol };
  if (spr > 0.028 && er24 < 0.36) return { conv: -1, vol24: effVol };

  if (c < hi24 * 0.992) return { conv: -1, vol24: effVol }; // must be breaking/holding near 6h highs
  if (c / s.emaFast - 1 > 0.028) return { conv: -1, vol24: effVol }; // avoid chasing late vertical spike

  const macroBonus = (s.emaMed > s.emaSlow ? 0.20 : 0) + (c >= hi48 * 0.995 ? 0.15 : 0);
  const conv = z16 * 0.28 + z24 * 0.25 + er16 * 0.6 + er24 * 0.4 + macroBonus;
  return { conv, vol24: effVol };
}

function decide(line: string): object {
  let parsed: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    parsed = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (parsed === null || typeof parsed !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = parsed;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }

  const ts = t as number;
  const oBig = BigInt(open);
  const cBig = BigInt(close);
  if (oBig <= 0n || cBig <= 0n) return HOLD;

  // 1. Advance mirror step & resolve fills for this asset
  mirror.onNewStep(ts);
  mirror.resolveForAsset(asset, ts, oBig, seriesMap.get(asset));
  mirror.latest.set(asset, cBig);

  const oNum = Number(oBig);
  const hNum = Number(BigInt(high));
  const lNum = Number(BigInt(low));
  const cNum = Number(cBig);

  const s = updateSeries(asset, ts, oNum, hNum, lNum, cNum);
  const stepIdx = mirror.currentStepIndex(ts);

  // Never submit an order on the final step (after_end rejection)
  if (stepIdx >= TOTAL_STEPS_HINT - 1) return HOLD;

  const heldQty = mirror.qty.get(asset) ?? 0n;

  // 2. Exit management if holding this asset
  if (heldQty > 0n && !mirror.hasPendingFor(asset)) {
    const meta = mirror.meta.get(asset);
    if (meta) {
      meta.barsHeld += 1;
      if (cNum > meta.peakClose) meta.peakClose = cNum;

      // Tactical late-window probe exits immediately after 1 step unless a real trend emerged
      if (meta.isProbe && meta.barsHeld >= 1 && computeConviction(s, stepIdx).conv <= 0) {
        if (mirror.queueSell(asset, MAX_TRADE_PCT, ts, cBig)) {
          return { action: 'sell', pct: MAX_TRADE_PCT };
        }
      }

      const retFromEntry = cNum / meta.entryPrice - 1;
      const peakGain = meta.peakClose / meta.entryPrice - 1;
      const pullbackFromPeak = 1 - cNum / meta.peakClose;
      const vol24 = realizedVol(s.closes, 24);
      const r1 = retN(s.closes, 1);
      const r2 = retN(s.closes, 2);
      const r4 = retN(s.closes, 4);
      const r8 = retN(s.closes, 8);
      const r12 = retN(s.closes, 12);

      // Trend-conditional trailing stop & volatility-aware hard stop
      const hardStopDist = Math.min(0.024, Math.max(0.016, 4.4 * vol24));
      const trendIntact = s.emaFast > s.emaMed * 0.9985 && s.emaMed > s.emaSlow;
      let trailDist = Math.min(0.032, Math.max(0.022, 5.2 * vol24));
      if (!trendIntact) {
        trailDist = Math.min(trailDist, 0.016);
      } else if (peakGain >= 0.07) {
        trailDist = 0.021;
      }

      const hitHardStop = retFromEntry <= -hardStopDist;
      const hitTrailingStop = peakGain >= 0.016 && pullbackFromPeak >= trailDist;
      const hitFlashCrash = (r1 <= -0.022 || r2 <= -0.026) && cNum < s.emaFast && meta.barsHeld >= 2;
      const hitMacroBreak = s.emaFast < s.emaMed && r12 <= -0.010 && meta.barsHeld >= 4;
      const hitEarlyReversal = peakGain < 0.02 && retFromEntry < 0 && s.emaFast < s.emaMed && r8 <= -0.008 && meta.barsHeld >= 4;
      const hitFailedBreakout = meta.barsHeld >= 16 && retFromEntry < -0.006 && r4 < -0.003;
      const hitStaleExit = meta.barsHeld >= 28 && retFromEntry < 0.004 && s.emaFast < s.emaMed;

      if (hitHardStop || hitTrailingStop || hitFlashCrash || hitMacroBreak || hitEarlyReversal || hitFailedBreakout || hitStaleExit) {
        if (mirror.queueSell(asset, MAX_TRADE_PCT, ts, cBig)) {
          return { action: 'sell', pct: MAX_TRADE_PCT };
        }
      }
    }
    return HOLD;
  }

  // 3. Minimum-1-trade tactical fallback if zero trades happened near the end of the window
  if (
    mirror.filledTrades === 0 &&
    heldQty === 0n &&
    !mirror.hasPendingFor(asset) &&
    mirror.pending.length === 0 &&
    stepIdx >= TOTAL_STEPS_HINT - 7 &&
    stepIdx <= TOTAL_STEPS_HINT - 3
  ) {
    const r1 = retN(s.closes, 1);
    const r2 = retN(s.closes, 2);
    if ((r1 >= -0.001 && r2 >= -0.002) || stepIdx >= TOTAL_STEPS_HINT - 4) {
      if (mirror.queueBuy(asset, MIN_TRADE_PCT, ts)) {
        return { action: 'buy', pct: MIN_TRADE_PCT };
      }
    }
  }

  // 4. Entry evaluation if not holding this asset
  if (heldQty === 0n && !mirror.hasPendingFor(asset) && !mirror.hasUnresolvedPendingFromPrevStep(ts)) {
    const { conv, vol24 } = computeConviction(s, stepIdx);
    if (conv >= 0.95) {
      const dd = mirror.currentDrawdownRatio();
      if (dd > 0.030) return HOLD;

      const eq = mirror.equityConservative();
      const avail = mirror.availableBtc(ts);
      const maxAvailPct = Number((avail * 100n) / eq);
      const currentExposurePct = Number((mirror.totalPositionValue() * 100n) / eq);

      const maxTotalExposure = dd > 0.015 ? 55 : 90;
      const roomPct = Math.max(0, maxTotalExposure - currentExposurePct);

      // Inverse-volatility sizing (24%..38%): balanced single-asset risk, diversified across leaders
      const volBase = Math.round((0.00118 / vol24) * 100);
      let targetPct = Math.max(24, Math.min(36, volBase));
      if (conv >= 1.55 && s.emaMed > s.emaSlow) targetPct = Math.min(40, targetPct + 4);
      if (s.emaMed <= s.emaSlow) targetPct = Math.min(targetPct, 28);
      if (dd > 0.012) targetPct = Math.min(targetPct, 24);

      const pct = Math.min(targetPct, roomPct, maxAvailPct, MAX_TRADE_PCT);
      if (pct >= MIN_TRADE_PCT) {
        if (mirror.queueBuy(asset, pct, ts)) {
          return { action: 'buy', pct };
        }
      }
    }
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = `${JSON.stringify(decide(line))}\n`;
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
