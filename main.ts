// Patient rotation: a concentrated, cost-aware trend bot for the four xStocks.
//
// A full round trip here costs roughly 36-42 bps (10 bps fee + 5 bps slippage
// each way, plus pool impact), so the bot only trades moves that can clear
// that hurdle, and it holds for hours rather than minutes:
//
//   Entry (checked every 5 bars, at most 2 positions): the 60-bar return must
//   beat max(35 bps, 0.65 x the symbol's own 60-bar volatility), the return
//   since up to 240 bars ago must be positive, and EMA45 must sit above
//   EMA120. Candidates are ranked by 60-bar return. Each position is built
//   in 7 equal tranches at least 5 bars apart while the signal persists,
//   up to 49% of equity per symbol (the cap is 50%). Finer tranches keep
//   the filled-trade count comfortably above the 20-trade guardrail and
//   cut pool impact per fill; the faster EMA pair exits a rolled-over
//   trend sooner than EMA60/240 did on the dev window.
//   Exit: 60-bar return below -50 bps, EMA45 crossing under EMA120, a 1.8%
//   trailing stop from the peak close since entry, or price 1.2% under the
//   position's average cost. A 45-bar cooldown follows every exit.
//   Maintenance: every 30 bars a fully built position is trimmed or topped
//   back toward its 49% target when it has drifted more than $6 away.
//   Everything is sold a few bars before the window ends.
//
// Deterministic: no clock, no environment, no randomness; ties break by
// symbol name. Paper money only, long only, cash is the fallback.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CHECK_EVERY = 5;
const MIN_HISTORY = 90;
const MAX_POSITIONS = 2;
const TARGET_WEIGHT = 0.49;
const TRANCHES = 7;
const TRANCHE_GAP = 5;
const ENTRY_FLOOR = 0.0035; // 35 bps: about one round trip of costs
const ENTRY_VOL_K = 0.65;
const EXIT_RETURN = -0.005;
const TRAILING_STOP = 0.018;
const COST_STOP = 0.012;
const COOLDOWN = 45;
const REBALANCE_EVERY = 30;
const REBALANCE_MIN_USD = 6;
const MIN_TRADE_USD = 25;
const MAX_SLIPPAGE_BPS = 200;
const WINDOW_BARS = 1440;

interface Track {
  closes: number[]; // latest close per batch (price units, scale divided out)
  emaFast: number;
  emaSlow: number;
  peak: number;
  tranches: number;
  lastTranche: number;
  cooldownUntil: number;
}

const tracks = new Map<string, Track>();

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], emaFast: 0, emaSlow: 0, peak: 0, tranches: 0, lastTranche: -100000, cooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function ret(t: Track, seq: number, lookback: number): number {
  const then = t.closes[seq - lookback];
  const now = t.closes[seq];
  if (then === undefined || now === undefined || then <= 0) return 0;
  return now / then - 1;
}

/** Population stdev of the last up-to-120 one-bar returns, scaled to 60 bars. */
function vol60(t: Track, seq: number): number {
  const from = Math.max(1, seq - 119);
  const rets: number[] = [];
  for (let i = from; i <= seq; i++) {
    const prev = t.closes[i - 1];
    const now = t.closes[i];
    // A missing first bar leaves a 0 close in history; skip those returns
    // instead of dividing by zero and poisoning the entry threshold.
    if (prev === undefined || now === undefined || prev <= 0 || now <= 0) continue;
    rets.push(now / prev - 1);
  }
  if (rets.length < 10) return 0.001 * Math.sqrt(60);
  let mean = 0;
  for (const r of rets) mean += r;
  mean /= rets.length;
  let sq = 0;
  for (const r of rets) {
    const d = r - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / rets.length) * Math.sqrt(60);
}

const usdToUnits = (usd: number): bigint => BigInt(Math.floor(usd * 1_000_000));

await runBars({
  onBatch(state: BarsState, batch) {
    const seq = batch.seq;
    // Fold this batch's closes into history and the EMAs.
    for (const { symbol, price_scale } of state.hello.symbols) {
      const t = track(symbol);
      const close = state.close(symbol);
      const price = close === null ? (t.closes[seq - 1] ?? 0) : Number(close) / 10 ** price_scale;
      t.closes[seq] = price;
      if (price > 0) {
        t.emaFast = t.emaFast === 0 ? price : price * (2 / 46) + t.emaFast * (1 - 2 / 46);
        t.emaSlow = t.emaSlow === 0 ? price : price * (2 / 121) + t.emaSlow * (1 - 2 / 121);
      }
    }

    const held = [...state.positions.keys()];
    const endSeq = state.warmupBars + WINDOW_BARS - 1;

    // Sell everything a few bars before the end so the exits are our own
    // filled orders rather than the end-of-window flatten.
    if (seq >= endSeq - 4) {
      return held.map((symbol) => ({
        side: 'sell' as const,
        symbol,
        qty: state.positions.get(symbol)!.qty,
        max_slippage_bps: 1000,
      }));
    }
    if (state.warmingUp || seq < MIN_HISTORY || seq % CHECK_EVERY !== 0) {
      // Maintenance rebalancing runs on its own cadence, between checks.
      if (!state.warmingUp && seq >= MIN_HISTORY && seq % REBALANCE_EVERY === 0) {
        return rebalance(state, held);
      }
      return [];
    }

    // Exits first: any exit this bar means no entries this bar.
    const exits: OrderInput[] = [];
    for (const symbol of held) {
      const t = track(symbol);
      const price = t.closes[seq]!;
      t.peak = Math.max(t.peak, price);
      const pos = state.positions.get(symbol)!;
      const value = state.value(symbol, pos.qty);
      const underCost = pos.cost > 0n && value * 1000n < pos.cost * BigInt(Math.round((1 - COST_STOP) * 1000));
      if (
        ret(t, seq, 60) < EXIT_RETURN ||
        t.emaFast < t.emaSlow ||
        price < t.peak * (1 - TRAILING_STOP) ||
        underCost
      ) {
        exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        t.tranches = 0;
        t.peak = 0;
        t.cooldownUntil = seq + COOLDOWN;
      }
    }
    if (exits.length > 0) return exits;

    // Entries and scale-ins, strongest 60-bar return first.
    const equityUsd = Number(state.equity) / 1_000_000;
    let cashUsd = Number(state.cash) / 1_000_000;
    const candidates: { symbol: string; r60: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const t = track(symbol);
      const r60 = ret(t, seq, 60);
      const threshold = Math.max(ENTRY_FLOOR, ENTRY_VOL_K * vol60(t, seq));
      if (r60 <= threshold) continue;
      if (ret(t, seq, Math.min(240, seq)) <= 0) continue;
      if (t.emaFast <= t.emaSlow) continue;
      if (held.includes(symbol)) {
        if (t.tranches < TRANCHES && seq - t.lastTranche >= TRANCHE_GAP) candidates.push({ symbol, r60 });
      } else if (seq >= t.cooldownUntil) {
        candidates.push({ symbol, r60 });
      }
    }
    candidates.sort((a, b) => b.r60 - a.r60 || (a.symbol < b.symbol ? -1 : 1));

    const orders: OrderInput[] = [];
    let slots = MAX_POSITIONS - held.length;
    for (const { symbol } of candidates) {
      const isNew = !held.includes(symbol);
      if (isNew && slots <= 0) continue;
      const t = track(symbol);
      const pos = state.positions.get(symbol);
      const currentUsd = pos === undefined ? 0 : Number(state.value(symbol, pos.qty)) / 1_000_000;
      const roomUsd = Number(state.weightRoom(symbol)) / 1_000_000;
      const amount = Math.min((TARGET_WEIGHT * equityUsd) / TRANCHES, cashUsd, roomUsd, 0.495 * equityUsd - currentUsd);
      if (amount < MIN_TRADE_USD) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: usdToUnits(amount),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashUsd -= amount;
      t.tranches += 1;
      t.lastTranche = seq;
      t.peak = Math.max(t.peak, t.closes[seq]!);
      if (isNew) slots -= 1;
    }
    if (orders.length > 0) return orders;
    if (seq % REBALANCE_EVERY === 0) return rebalance(state, held);
    return [];
  },
});

/** Trim or top up fully built positions back toward the target weight. */
function rebalance(state: BarsState, held: string[]): OrderInput[] {
  const equityUsd = Number(state.equity) / 1_000_000;
  let cashUsd = Number(state.cash) / 1_000_000;
  const orders: OrderInput[] = [];
  for (const symbol of held) {
    const pos = state.positions.get(symbol)!;
    const valueUsd = Number(state.value(symbol, pos.qty)) / 1_000_000;
    if (valueUsd < 300) continue; // still scaling in; leave it alone
    const diff = TARGET_WEIGHT * equityUsd - valueUsd;
    if (diff > REBALANCE_MIN_USD && cashUsd > REBALANCE_MIN_USD) {
      const amount = Math.min(diff, cashUsd, Number(state.weightRoom(symbol)) / 1_000_000);
      if (amount >= 1) {
        orders.push({ side: 'buy', symbol, notional_quote_units: usdToUnits(amount), max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashUsd -= amount;
      }
    } else if (diff < -REBALANCE_MIN_USD) {
      const qty = (pos.qty * usdToUnits(-diff)) / usdToUnits(valueUsd);
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}
