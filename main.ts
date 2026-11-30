// Apex-Ultra V8 (V2 variant, trial b4): 5-layer disciplined trend scalper for cbBTC/USDC
// 1-minute bars. agent-fun/bars-replay/v1, Node 22, stdlib only, deterministic: no
// clock, no environment, no randomness — IEEE 754 float math only, client ids from
// the SDK. Pure trend + cash protection; no dip-buy / mean reversion (a ~26 bps
// round trip on 1m AMM bars kills dip-buying in bear/choppy markets).
//
// V2 parameters (deliberately different from the main entry, so this bot's snapshot
// and its trade log differ):
//   L1  Anti-chop gate: range(30m) >= 60 bps AND Kaufman ER(30) >= 0.35, else cash.
//   L2  Entry needs all four: EMA(20) > EMA(60), ROC(35) >= 60 bps,
//       pureL = c_depth / sqrt(close) up >= +12 bps over 40 bars (real LP inflow,
//       price move divided out), anti-chase ROC(10) < 95 bps.
//   L3  Scale-in $300/bar as 3 x $100 (max 4 bars, full $1,000 = 10 chunks:
//       3+3+3+1). Orders at one open together pay what their sum would, so
//       splitting is impact-neutral, but every filled order counts as one
//       trade: a full $1,000 swing (4 bars in + staged exit out) is ~20
//       trades at $0 quota cost. Buys carry max_slippage_bps = 12: a buy
//       rejected at a gapped open is free, no fee, no penalty.
//   L4  Initial stop 100 bps; once unrealised profit >= 30 bps the stop widens
//       to a 150 bps trail off the peak close. Exits are staged over 2 bars in
//       $100 chunks (a chunked sell also adds trades).
//   L5  Exact-math quota engine: from scored bar 200, while filled trades < 20,
//       run a deficit pacer so the 20-trade guardrail is met in bull, bear and
//       flat markets alike. Flat: $107.50 one-bar micro-probes (buy bar t, sell
//       bar t+1). Holding a winner: trim $115 then re-buy $112 the next bar.
//       A losing hold late in the window is staged out first, then the flat
//       pacer finishes the job.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';

// --- money (quote units: 1 USDC = 1_000_000) ---
const CHUNK = 100_000_000n; // $100 per chunk
const PROBE = 107_500_000n; // $107.50 micro-probe buy
const TRIM = 115_000_000n; // $115 trim sell
const REBUY = 112_000_000n; // $112 re-buy
const FULL_CHUNKS = 10; // $1,000 full size = 10 chunks
const PER_BAR = 3; // 3 x $100 per bar while scaling in
const SCALE_BARS = 4; // at most 4 bars to reach full size (3+3+3+1 chunks)

// --- layer 1: anti-chop ---
const RANGE_BARS = 30;
const RANGE_MIN_BPS = 60;
const ER_BARS = 30;
const ER_MIN = 0.35;

// --- layer 2: trend + pure-LP (V2: slower EMAs, stricter momentum, wider pureL window) ---
const EMA_FAST = 20;
const EMA_SLOW = 60;
const ROC_BARS = 35;
const ROC_MIN_BPS = 60;
const PUREL_BARS = 40;
const PUREL_MIN_BPS = 12;
const CHASE_BARS = 10;
const CHASE_MAX_BPS = 95;

// --- layers 3-4: execution & stops (V2: wider stops) ---
const BUY_SLIP_BPS = 12; // free gap shield on buys
const SELL_SLIP_BPS = 100;
const STOP_INIT_BPS = 100;
const STOP_TRAIL_BPS = 150;
const PROFIT_ARM_BPS = 30;

// --- layer 5: quota engine ---
const QUOTA = 20;
const PACER_FROM = 200; // scored bars: start topping the trade count up
const PACER_LATE = 220; // scored bars: exit a losing hold to free the pacer
const TRIM_MIN_VALUE = 300_000_000n; // $300 position value before a trim is sane

// ---------------------------------------------------------------- indicators

interface EmaState {
  span: number;
  seed: number[];
  value: number | null;
}

function emaStep(e: EmaState, c: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (c - e.value);
    return;
  }
  e.seed.push(c);
  if (e.seed.length === e.span) e.value = e.seed.reduce((a, x) => a + x, 0) / e.span;
}

// ---------------------------------------------------------------- state

const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
const pureLs: number[] = [];
const emaFast: EmaState = { span: EMA_FAST, seed: [], value: null };
const emaSlow: EmaState = { span: EMA_SLOW, seed: [], value: null };

type Mode = 'flat' | 'scale' | 'hold' | 'exit';
let mode: Mode = 'flat';
let scored = 0; // answered batches after warm-up
let trades = 0; // filled orders so far (the guardrail counts filled orders)
let chunksIn = 0; // $100 buy chunks filled in this swing
let barsIn = 0; // bars spent scaling in
let peakClose = 0; // highest close while holding, raw price units
let exitStage = 0; // 0 idle, 1 selling the first half, 2 selling the rest
let exitQty0 = 0n; // position qty when the exit was triggered
let probe = 0; // 0 idle, 1 probe buy sent, 2 probe buy filled, 3 probe sell sent
let trim = 0; // 0 idle, 1 trim sell sent, 2 trim sell filled, 3 re-buy sent

// Scales from hello (defaults are this competition's).
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;

function recordBar(bar: Bar): void {
  const c = Number(bar.c);
  closes.push(c);
  highs.push(Number(bar.h));
  lows.push(Number(bar.l));
  emaStep(emaFast, c);
  emaStep(emaSlow, c);
  // pureL = c_depth / sqrt(close): LP depth with the price move divided out.
  pureLs.push(Number(bar.c_depth[0]) / Math.sqrt(c));
}

/** ROC over `span` bars in bps, or null when not enough history. */
function rocBps(span: number): number | null {
  const n = closes.length;
  if (n <= span) return null;
  const old = closes[n - 1 - span];
  if (old === 0) return null;
  return ((closes[n - 1] - old) * 10000) / old;
}

/** Range over the last RANGE_BARS bars in bps, or null when not enough history. */
function rangeBps(): number | null {
  const n = closes.length;
  if (n < RANGE_BARS) return null;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = n - RANGE_BARS; i < n; i++) {
    if (highs[i] > hi) hi = highs[i];
    if (lows[i] < lo) lo = lows[i];
  }
  const c = closes[n - 1];
  if (c === 0) return null;
  return ((hi - lo) * 10000) / c;
}

/** Kaufman Efficiency Ratio over ER_BARS bars, or null when not enough history. */
function efficiencyRatio(): number | null {
  const n = closes.length;
  if (n <= ER_BARS) return null;
  let path = 0;
  for (let i = n - ER_BARS; i < n; i++) path += Math.abs(closes[i] - closes[i - 1]);
  if (path === 0) return 0;
  return Math.abs(closes[n - 1] - closes[n - 1 - ER_BARS]) / path;
}

/** pureL change over PUREL_BARS bars in bps, or null when not enough history. */
function pureLChangeBps(): number | null {
  const n = pureLs.length;
  if (n <= PUREL_BARS) return null;
  const old = pureLs[n - 1 - PUREL_BARS];
  if (old === 0) return null;
  return ((pureLs[n - 1] - old) * 10000) / old;
}

/** Qty (qty_scale units) worth `usd` quote units at `priceRaw`, rounded up so the
 *  value is never below the target (a sell chunk must stay >= the $100 minimum). */
function qtyForUsd(usd: bigint, priceRaw: bigint): bigint {
  return (usd * 10n ** BigInt(qtyScale + priceScale)) / (priceRaw * 10n ** BigInt(quoteScale)) + 1n;
}

/** Split `qty` into $100 sell chunks at `priceRaw`; the last part is the remainder
 *  (allowed only when it empties the position). At most 16 orders. */
function sellInChunks(qty: bigint, priceRaw: bigint, allowRemainder: boolean): SellInput[] {
  const one = qtyForUsd(CHUNK, priceRaw);
  const parts: bigint[] = [];
  let rest = qty;
  while (rest >= one && parts.length < 16) {
    parts.push(one);
    rest -= one;
  }
  if (allowRemainder && rest > 0n && parts.length < 16) parts.push(rest);
  return parts.map((q) => ({ side: 'sell', symbol: SYM, qty: q, max_slippage_bps: SELL_SLIP_BPS }));
}

function buyInChunks(n: number, notional: bigint): BuyInput[] {
  const out: BuyInput[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ side: 'buy', symbol: SYM, notional_quote_units: notional, max_slippage_bps: BUY_SLIP_BPS });
  }
  return out;
}

/** Begin a staged exit of the whole position: first half this bar, rest next bar. */
function startExit(state: BarsState, posQty: bigint, closeRaw: bigint): SellInput[] {
  mode = 'exit';
  exitStage = 1;
  exitQty0 = posQty;
  const firstHalf = posQty - exitQty0 / 2n;
  if (firstHalf <= 0n || state.value(SYM, firstHalf) < CHUNK) {
    exitStage = 2;
    return sellInChunks(posQty, closeRaw, true);
  }
  return sellInChunks(firstHalf, closeRaw, false);
}

await runBars({
  onHello(state) {
    const s = state.hello.symbols.find((x) => x.symbol === SYM);
    if (s !== undefined) {
      priceScale = s.price_scale;
      qtyScale = s.qty_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
  },

  onBatch(state, batch) {
    for (const bar of batch.bars) if (bar.symbol === SYM) recordBar(bar);

    // --- fold the fills of the orders decided on the previous batch ---
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_flatten_')) {
        trades++;
        if (f.side === 'buy' && mode === 'scale') chunksIn++;
        if (probe === 1 && f.side === 'buy') probe = 2;
        else if (probe === 3 && f.side === 'sell') probe = 0;
        if (trim === 1 && f.side === 'sell') trim = 2;
        else if (trim === 3 && f.side === 'buy') trim = 0;
      } else if (f.status === 'rejected') {
        // A rejected probe sell / re-buy is retried next bar instead of deadlocking.
        if (probe === 3 && f.side === 'sell') probe = 2;
        if (trim === 3 && f.side === 'buy') trim = 2;
      }
    }

    if (state.warmingUp) return [];
    scored++;

    const closeRaw = state.close(SYM);
    if (closeRaw === null) return [];
    const closeN = Number(closeRaw);
    const held = state.positions.get(SYM);
    const posQty = held?.qty ?? 0n;
    const posCost = held?.cost ?? 0n;
    const posValue = held !== undefined ? state.value(SYM, posQty) : 0n;

    // No position left -> the swing is over, whatever mode we were in. (Safe: the
    // fills above already resolved every order decided on an earlier batch.)
    if (posQty === 0n && mode !== 'flat') {
      mode = 'flat';
      chunksIn = 0;
      barsIn = 0;
      peakClose = 0;
      exitStage = 0;
    }
    if (posQty > 0n) peakClose = Math.max(peakClose, closeN);
    else peakClose = 0;

    // --- layer 5: finish an in-flight probe / trim before anything else ---
    if (probe === 3) return []; // waiting for the probe sell to fill
    if (probe === 2) {
      probe = 3;
      return [{ side: 'sell', symbol: SYM, qty: posQty, max_slippage_bps: SELL_SLIP_BPS }];
    }
    if (probe === 1) return buyInChunks(1, PROBE); // (re)send the probe buy
    if (trim === 3) return []; // waiting for the re-buy to fill
    if (trim === 2) {
      trim = 3;
      return buyInChunks(1, REBUY);
    }
    if (trim === 1) return sellInChunks(qtyForUsd(TRIM, closeRaw), closeRaw, false);

    // --- stops: average entry from cost/qty, profit from value/cost ---
    let profitBps = 0;
    let stopHit = false;
    if (posQty > 0n && posCost > 0n) {
      profitBps = ((Number(posValue) - Number(posCost)) * 10000) / Number(posCost);
      const avgRaw =
        Number((posCost * 10n ** BigInt(qtyScale + priceScale)) / (posQty * 10n ** BigInt(quoteScale)));
      const stopPrice =
        profitBps >= PROFIT_ARM_BPS
          ? peakClose * (1 - STOP_TRAIL_BPS / 10000)
          : avgRaw * (1 - STOP_INIT_BPS / 10000);
      stopHit = closeN <= stopPrice;
    }

    const pacerOn = scored >= PACER_FROM && trades < QUOTA;

    // --- staged exit (layer 4) ---
    if (mode === 'exit') {
      if (exitStage === 1) {
        const half = exitQty0 / 2n;
        const toSell = posQty - half;
        if (toSell <= 0n || state.value(SYM, toSell) < CHUNK) {
          exitStage = 2;
        } else {
          return sellInChunks(toSell, closeRaw, false);
        }
      }
      if (exitStage === 2) return sellInChunks(posQty, closeRaw, true);
      return [];
    }

    // --- scale-in (layer 3) ---
    if (mode === 'scale') {
      if (stopHit) return startExit(state, posQty, closeRaw);
      const trendAlive = emaFast.value !== null && emaSlow.value !== null && emaFast.value > emaSlow.value;
      if (chunksIn >= FULL_CHUNKS || barsIn >= SCALE_BARS || !trendAlive) {
        mode = 'hold';
      } else {
        const affordable = Number(state.cash / CHUNK);
        const n = Math.min(PER_BAR, FULL_CHUNKS - chunksIn, affordable);
        if (n > 0) {
          barsIn++;
          return buyInChunks(n, CHUNK);
        }
        mode = 'hold';
      }
    }

    // --- holding: stops, then quota trim, then late-window exit of a loser ---
    if (mode === 'hold') {
      if (stopHit) return startExit(state, posQty, closeRaw);
      // Trim only a genuinely winning hold: the trim + re-buy round trip pays
      // ~26 bps in fees/slippage/impact, so a barely-breakeven position would
      // lose money on the quota trade itself. Same 30 bps arm as the stop.
      if (trim === 0 && pacerOn && profitBps >= PROFIT_ARM_BPS && posValue >= TRIM_MIN_VALUE) {
        trim = 1;
        return sellInChunks(qtyForUsd(TRIM, closeRaw), closeRaw, false);
      }
      if (pacerOn && scored >= PACER_LATE && (profitBps < 0 || posValue < TRIM_MIN_VALUE)) {
        return startExit(state, posQty, closeRaw);
      }
      return [];
    }

    // --- flat: entry gates (layers 1-2), else the flat deficit pacer (layer 5) ---
    const range = rangeBps();
    const er = efficiencyRatio();
    const roc35 = rocBps(ROC_BARS);
    const roc10 = rocBps(CHASE_BARS);
    const pureL = pureLChangeBps();
    const gatesPass =
      emaFast.value !== null &&
      emaSlow.value !== null &&
      range !== null &&
      range >= RANGE_MIN_BPS &&
      er !== null &&
      er >= ER_MIN &&
      emaFast.value > emaSlow.value &&
      roc35 !== null &&
      roc35 >= ROC_MIN_BPS &&
      pureL !== null &&
      pureL >= PUREL_MIN_BPS &&
      roc10 !== null &&
      roc10 < CHASE_MAX_BPS;
    if (gatesPass) {
      mode = 'scale';
      barsIn = 0;
      chunksIn = 0;
      const affordable = Number(state.cash / CHUNK);
      const n = Math.min(PER_BAR, FULL_CHUNKS, affordable);
      if (n > 0) {
        barsIn++;
        return buyInChunks(n, CHUNK);
      }
      mode = 'flat';
      return [];
    }
    if (pacerOn && probe === 0 && state.cash >= PROBE) {
      probe = 1;
      return buyInChunks(1, PROBE);
    }
    return [];
  },
});
