/**
 * Local exact-ledger backtester, synthetic stress-test suite, and determinism verifier.
 * Mirrors make.fun's sim/btc-ledger/ledger.ts BigInt arithmetic and lockstep stdin/stdout protocol.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const PBTC_PER_BTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;

export interface Candle {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  step: number;
}

export interface RunResult {
  name: string;
  score: bigint;
  final: bigint;
  drawdownPpm: bigint;
  trades: number;
  rejected: number;
  fees: bigint;
  rawLines: string[];
}

const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;
const val = (q: bigint, p: bigint): bigint => (q * p) / QTY_PER_UNIT;

function parseDecision(line: string): { action: 'hold' } | { action: 'buy' | 'sell'; pct: number } | null {
  let x: unknown;
  try {
    x = JSON.parse(line);
  } catch {
    return null;
  }
  if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (o.action === 'hold') return keys === 'action' ? { action: 'hold' } : null;
  if (o.action !== 'buy' && o.action !== 'sell') return null;
  if (keys !== 'action,pct') return null;
  const pct = o.pct;
  if (typeof pct !== 'number' || !Number.isInteger(pct) || pct < 20 || pct > 100) return null;
  return { action: o.action, pct };
}

function scoreOf(curve: readonly bigint[]) {
  let peak = curve[0]!;
  let num = 1n;
  let den = 1n;
  for (const e of curve) {
    if (e > peak) peak = e;
    if (e * den < num * peak) {
      num = e;
      den = peak;
    }
  }
  const final = curve[curve.length - 1]!;
  return {
    final,
    score: (final * num) / den,
    drawdownPpm: ((den - num) * 1_000_000n) / den,
  };
}

/**
 * Drives a bot in strict lockstep over stdin/stdout and grades it with exact LedgerEngine math.
 */
async function runBotLockstep(botPath: string, name: string, steps: readonly (readonly Candle[])[], trace = false): Promise<RunResult> {
  const child = spawn(process.execPath, [botPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });

  // Line reader for stdout
  let buf = Buffer.alloc(0);
  const lineQueue: string[] = [];
  let lineResolver: ((line: string) => void) | null = null;
  let closed = false;
  let closeReject: ((err: Error) => void) | null = null;

  child.stdout.on('data', (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    for (let nl = buf.indexOf(0x0a); nl !== -1; nl = buf.indexOf(0x0a)) {
      const line = buf.subarray(0, nl).toString('utf8');
      buf = buf.subarray(nl + 1);
      if (lineResolver) {
        const res = lineResolver;
        lineResolver = null;
        res(line);
      } else {
        lineQueue.push(line);
      }
    }
  });

  const exitPromise = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      closed = true;
      if (closeReject) {
        closeReject(new Error(`Bot exited prematurely (code=${code})`));
        closeReject = null;
      }
      resolve(code);
    });
  });

  function readLine(): Promise<string> {
    if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift()!);
    if (closed) return Promise.reject(new Error('Bot stdout closed early'));
    return new Promise((resolve, reject) => {
      lineResolver = resolve;
      closeReject = reject;
    });
  }

  let btc = START_PBTC;
  const qty = new Map<string, bigint>(UNIVERSE.map((a) => [a, 0n]));
  const latest = new Map<string, bigint>();
  let pending: PendingOrder[] = [];
  const curve: bigint[] = [START_PBTC];
  let trades = 0;
  let rejected = 0;
  let fees = 0n;
  const rawLines: string[] = [];

  const equity = (): bigint => {
    let e = btc;
    for (const [a, q] of qty) {
      if (q > 0n) e += val(q, latest.get(a)!);
    }
    return e;
  };

  const lastStep = steps.length - 1;
  for (let k = 0; k < steps.length; k++) {
    const step = steps[k]!;
    // Fill pending orders
    const opens = new Map(step.map((c) => [c.asset, c.o]));
    for (const p of pending) {
      const open = opens.get(p.asset);
      if (open === undefined) {
        rejected++;
        continue;
      }
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
        if (q === 0n) {
          rejected++;
          continue;
        }
        btc -= p.amount;
        qty.set(p.asset, qty.get(p.asset)! + q);
        fees += p.amount - afterFee(p.amount);
        if (trace) console.log(`  [${name}] step ${k} FILL BUY ${p.asset} btc=${fmtBtc(p.amount)} @ ${open}`);
      } else {
        const gross = val(p.amount, open);
        const proceeds = afterFee(gross);
        btc += proceeds;
        qty.set(p.asset, qty.get(p.asset)! - p.amount);
        fees += gross - proceeds;
        if (trace) console.log(`  [${name}] step ${k} FILL SELL ${p.asset} btc=${fmtBtc(proceeds)} @ ${open}`);
      }
      trades++;
    }
    pending = [];

    for (const cd of step) {
      latest.set(cd.asset, cd.c);
      const wire = JSON.stringify({
        asset: cd.asset,
        t: cd.t,
        open: cd.o.toString(),
        high: cd.h.toString(),
        low: cd.l.toString(),
        close: cd.c.toString(),
        volume: '0',
      });
      child.stdin.write(wire + '\n');
      const ans = await readLine();
      rawLines.push(ans);

      const d = parseDecision(ans);
      if (d === null) {
        rejected++;
      } else if (d.action !== 'hold') {
        if (k === lastStep) {
          rejected++;
        } else {
          const want = (equity() * BigInt(d.pct)) / 100n;
          if (d.action === 'buy') {
            const waiting = pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
            if (want > btc - waiting) rejected++;
            else pending.push({ asset: cd.asset, side: 'buy', amount: want, step: k });
          } else {
            const selling = pending.reduce((s, p) => (p.side === 'sell' && p.asset === cd.asset ? s + p.amount : s), 0n);
            const left = qty.get(cd.asset)! - selling;
            if (left <= 0n) rejected++;
            else {
              const q = (want * QTY_PER_UNIT) / cd.c;
              if (q === 0n) rejected++;
              else pending.push({ asset: cd.asset, side: 'sell', amount: q >= left ? left : q, step: k });
            }
          }
        }
      }
    }
    curve.push(equity());
  }

  for (const _p of pending) rejected++;
  pending = [];

  for (const a of UNIVERSE) {
    const q = qty.get(a)!;
    if (q === 0n) continue;
    const price = latest.get(a)!;
    const gross = val(q, price);
    const proceeds = afterFee(gross);
    btc += proceeds;
    qty.set(a, 0n);
    fees += gross - proceeds;
  }
  curve.push(btc);

  child.stdin.end();
  const exitCode = await exitPromise;
  if (exitCode !== 0) {
    throw new Error(`Bot exited with code ${exitCode}, stderr=${stderr}`);
  }
  if (stderr.length > 0) {
    // Allow empty stderr; flag unexpected stderr
    console.warn(`[${name}] stderr:`, stderr.slice(0, 300));
  }

  const sc = scoreOf(curve);
  return {
    name,
    score: sc.score,
    final: sc.final,
    drawdownPpm: sc.drawdownPpm,
    trades,
    rejected,
    fees,
    rawLines,
  };
}

function loadPracticeDataset(kitDir: string): Candle[][] {
  const dir = path.join(kitDir, 'dataset', 'candles');
  const readSeries = (sym: string) => {
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(dir, `${sym}.ndjson.gz`))).toString('utf8');
    return raw.trim().split('\n').map((l) => JSON.parse(l) as { t: number; o: string; h: string; l: string; c: string });
  };
  const btc = readSeries('BTC');
  const btcMap = new Map(btc.map((c) => [c.t, c]));
  const assets = new Map(UNIVERSE.map((a) => [a, new Map(readSeries(a).map((c) => [c.t, c]))]));
  const startMs = btc[0]!.t - STEP_MS;
  const steps: Candle[][] = [];
  for (let k = 0; k < 288; k++) {
    const t = startMs + (k + 1) * STEP_MS;
    const bc = btcMap.get(t);
    const step: Candle[] = [];
    if (bc) {
      const bo = BigInt(bc.o);
      const bh = BigInt(bc.h);
      const bl = BigInt(bc.l);
      const bcl = BigInt(bc.c);
      for (const a of UNIVERSE) {
        const ac = assets.get(a)!.get(t);
        if (!ac) continue;
        const ao = BigInt(ac.o);
        const ah = BigInt(ac.h);
        const al = BigInt(ac.l);
        const acl = BigInt(ac.c);
        const o = (ao * PBTC_PER_BTC) / bo;
        const c = (acl * PBTC_PER_BTC) / bcl;
        const hCand = (ah * PBTC_PER_BTC) / bl;
        const lCand = (al * PBTC_PER_BTC) / bh;
        const h = [o, c, hCand].reduce((x, y) => (y > x ? y : x));
        const l = [o, c, lCand].reduce((x, y) => (y < x ? y : x));
        step.push({ asset: a, t, o, h, l, c });
      }
    }
    steps.push(step);
  }
  return steps;
}

/** Deterministic PRNG (Mulberry32) + Box-Muller normal */
function makeRng(seed: number) {
  let s = seed >>> 0;
  const rand = (): number => {
    s += 0x6d2b79f5;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randn = (): number => {
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  return { rand, randn };
}

type StepDriftFn = (k: number, assetIdx: number, randn: () => number) => { drift: number; vol: number; missingProb?: number };

function buildSynthetic(name: string, seed: number, stepFn: StepDriftFn, btcMissingSteps: Set<number> = new Set()): { name: string; steps: Candle[][] } {
  const { rand, randn } = makeRng(seed);
  const basePrices = [30_000_000_000, 1_300_000_000, 25_000_000]; // approximate pBTC per ETH/SOL/RAY
  const t0 = 1796947200000;
  const prices = [...basePrices];
  const steps: Candle[][] = [];

  for (let k = 0; k < 288; k++) {
    const t = t0 + (k + 1) * STEP_MS;
    const step: Candle[] = [];
    const skipBtc = btcMissingSteps.has(k);
    for (let i = 0; i < UNIVERSE.length; i++) {
      const { drift, vol, missingProb = 0 } = stepFn(k, i, randn);
      const o = prices[i]!;
      // Simulate micro-ticks within bar for H/L
      const r1 = drift * 0.5 + vol * 0.7 * randn();
      const r2 = drift * 0.5 + vol * 0.7 * randn();
      const mid = o * Math.exp(r1);
      const c = mid * Math.exp(r2);
      const extraSpread = vol * (0.6 + 0.6 * rand());
      const h = Math.max(o, c, mid) * Math.exp(extraSpread);
      const l = Math.min(o, c, mid) * Math.exp(-extraSpread);
      prices[i] = c;
      if (!skipBtc && rand() >= missingProb) {
        step.push({
          asset: UNIVERSE[i]!,
          t,
          o: BigInt(Math.max(100, Math.round(o))),
          h: BigInt(Math.max(100, Math.round(h))),
          l: BigInt(Math.max(100, Math.round(l))),
          c: BigInt(Math.max(100, Math.round(c))),
        });
      }
    }
    steps.push(step);
  }
  return { name, steps };
}

function generateStressSuites() {
  return [
    // 1. Bear Market / Alt Bleed (-12% to -18% bleed with noisy dead-cat bounces)
    buildSynthetic('1_bear_bleed', 101, (k, i) => ({
      drift: (i === 0 ? -0.00045 : i === 1 ? -0.00060 : -0.00075) + (k % 48 >= 12 && k % 48 <= 18 ? 0.0012 : 0),
      vol: 0.0038 + i * 0.0005,
    })),

    // 2. Sideways High-Vol Chop (mean reverting / zero net drift, frequent fakeouts)
    buildSynthetic('2_sideways_chop', 202, (k, i) => ({
      drift: Math.sin((k + i * 5) / 4.5) * 0.0022,
      vol: 0.0042 + i * 0.0006,
    })),

    // 3. Early Flash Crash + V-Recovery (-12% crash in steps 20..26, then recovery)
    buildSynthetic('3_early_flash_crash', 303, (k, i) => {
      if (k >= 20 && k <= 26) return { drift: -0.018, vol: 0.008 };
      if (k > 26 && k <= 120) return { drift: 0.0013, vol: 0.0035 };
      return { drift: 0.0002, vol: 0.0032 + i * 0.0004 };
    }),

    // 4. Late Flash Crash (steady +9% rally for 210 bars, then sudden -15% crash)
    buildSynthetic('4_late_flash_crash', 404, (k, i) => {
      if (k < 210) return { drift: 0.00042 + i * 0.00005, vol: 0.0028 };
      if (k <= 222) return { drift: -0.013, vol: 0.007 };
      return { drift: -0.0002, vol: 0.004 };
    }),

    // 5. Single-Alt Breakout (ETH/SOL drift down, RAY surges +18% in mid-to-late window)
    buildSynthetic('5_single_alt_breakout', 505, (k, i) => {
      if (i === 2 && k >= 80 && k <= 250) return { drift: 0.00105, vol: 0.0038 };
      return { drift: -0.00022, vol: 0.0032 };
    }),

    // 6. Multi-Alt Sustained Bull (steady alt season +12% to +16%)
    buildSynthetic('6_alt_bull_trend', 606, (_k, i) => ({
      drift: 0.00042 + i * 0.00008,
      vol: 0.0030 + i * 0.0004,
    })),

    // 7. Two-Wave Pump & Dump (+10% rally, -11% dump, +8% second rally)
    buildSynthetic('7_two_wave_pump_dump', 707, (k, i) => {
      if (k >= 30 && k < 90) return { drift: 0.0016 + i * 0.0002, vol: 0.0034 };
      if (k >= 90 && k < 140) return { drift: -0.0022 - i * 0.0002, vol: 0.0048 };
      if (k >= 170 && k < 245) return { drift: 0.0012 + i * 0.00015, vol: 0.0034 };
      return { drift: -0.0001, vol: 0.0032 };
    }),

    // 8. Sparse Missing Candles + Mild Uptrend (tests gap resilience & pending order tracking)
    buildSynthetic(
      '8_sparse_gaps_regime',
      808,
      (k, i) => ({
        drift: k > 100 ? 0.0005 : -0.0002,
        vol: 0.0035,
        missingProb: 0.018,
      }),
      new Set([55, 142, 240]),
    ),

    // 9. Pure Relentless Bear Crash (tests zero-signal minimum-1-trade late-window probe)
    buildSynthetic('9_pure_crash', 909, (_k, i) => ({
      drift: -0.0010 - i * 0.00015,
      vol: 0.0025,
    })),
  ];
}

function fmtBtc(pbtc: bigint): string {
  const n = Number(pbtc) / 1e12;
  return n.toFixed(6);
}

async function main() {
  const args = process.argv.slice(2);
  const traceArg = args.find((a) => a.startsWith('--trace'));
  const traceTarget = traceArg && traceArg.includes('=') ? traceArg.split('=')[1] : null;
  const trace = Boolean(traceArg);
  const posArgs = args.filter((a) => !a.startsWith('--'));
  const rootDir = path.resolve(import.meta.dirname, '..');
  const botPath = posArgs[0] ? path.resolve(posArgs[0]) : path.join(rootDir, 'main.ts');
  const kitDir = posArgs[1]
    ? path.resolve(posArgs[1])
    : path.resolve(rootDir, '..', 'u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit');

  console.log(`Testing bot: ${botPath}`);

  const results: RunResult[] = [];

  if (fs.existsSync(path.join(kitDir, 'dataset', 'candles', 'BTC.ndjson.gz'))) {
    const practiceSteps = loadPracticeDataset(kitDir);
    const r1 = await runBotLockstep(botPath, '0_practice', practiceSteps, trace && (!traceTarget || traceTarget === '0_practice'));
    const r2 = await runBotLockstep(botPath, '0_practice_rep', practiceSteps, false);
    const h1 = createHash('sha256').update(r1.rawLines.join('\n')).digest('hex');
    const h2 = createHash('sha256').update(r2.rawLines.join('\n')).digest('hex');
    if (h1 !== h2) {
      throw new Error(`DETERMINISM FAILURE: ${h1} !== ${h2}`);
    }
    console.log(`Determinism check PASSED (sha256=${h1.slice(0, 16)}..., lines=${r1.rawLines.length})`);
    results.push(r1);
  } else {
    console.log('Practice dataset not found at', kitDir, '- running synthetic stress tests only.');
  }

  for (const suite of generateStressSuites()) {
    const shouldTrace = trace && (traceTarget ? suite.name === traceTarget : suite.name === '6_alt_bull_trend');
    results.push(await runBotLockstep(botPath, suite.name, suite.steps, shouldTrace));
  }

  console.log('\n=== Backtest & Stress-Test Summary ===');
  console.log(
    'Suite'.padEnd(24) +
      'Score(BTC)'.padStart(12) +
      'Final(BTC)'.padStart(12) +
      'MaxDD(%)'.padStart(10) +
      'Trades'.padStart(8) +
      'Rej'.padStart(6) +
      'Fees(BTC)'.padStart(12),
  );
  console.log('-'.repeat(84));

  let minScore = results[0]!.score;
  let sumScore = 0n;
  for (const r of results) {
    if (r.trades < 1) {
      throw new Error(`Suite ${r.name} failed minimum 1 filled trade requirement!`);
    }
    if (r.score < minScore) minScore = r.score;
    sumScore += r.score;
    const ddPct = (Number(r.drawdownPpm) / 10_000).toFixed(2) + '%';
    console.log(
      r.name.padEnd(24) +
        fmtBtc(r.score).padStart(12) +
        fmtBtc(r.final).padStart(12) +
        ddPct.padStart(10) +
        String(r.trades).padStart(8) +
        String(r.rejected).padStart(6) +
        fmtBtc(r.fees).padStart(12),
    );
  }

  const avgScore = sumScore / BigInt(results.length);
  console.log('-'.repeat(84));
  console.log(`Mean Score: ${fmtBtc(avgScore)} BTC | Worst Score: ${fmtBtc(minScore)} BTC`);

  // Protocol & malformed-input lockstep sanity check
  const malformedChild = spawn(process.execPath, [botPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const badInputs = ['', 'not json', '{"asset":"ETH"}', '{"asset":"ETH","t":1796084100000,"open":"abc","high":"1","low":"1","close":"1","volume":"0"}'];
  let badOut = '';
  malformedChild.stdout.on('data', (d: Buffer) => {
    badOut += d.toString('utf8');
  });
  for (const line of badInputs) malformedChild.stdin.write(line + '\n');
  malformedChild.stdin.end();
  const code = await new Promise<number | null>((resolve) => malformedChild.on('close', resolve));
  const outLines = badOut.trim().split('\n');
  if (code !== 0 || outLines.length !== badInputs.length || outLines.some((l) => l !== '{"action":"hold"}')) {
    throw new Error(`Malformed-input check failed: code=${code}, out=${badOut}`);
  }
  console.log('Protocol malformed-input lockstep check PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
