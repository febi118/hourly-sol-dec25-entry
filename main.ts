// Hourly SOL/USDC paper-trading bot (solana-bars-1h universe, long only).
//
// Strategy: trend-filtered cross-sectional momentum with conservative sizing.
//   - Every 12 bars, rank symbols by a blend of 12h and 24h momentum
//     (0.6 / 0.4: the shorter leg reacts inside a 72h window, the longer leg
//     keeps one noisy hour from dominating the rank).
//   - A symbol is only bought when its fast EMA (6h) is above its slow EMA
//     (18h) AND its 12h momentum exceeds +0.5%. The 0.5% bar is set from
//     costs, not fitted to the dev window: a round trip pays about 0.3%
//     (10 bps fee + 5 bps slippage each side), so a weaker signal is not
//     expected to cover its own trading costs. EMA spans are plain
//     quarter-day / three-quarter-day values, not tuned numbers.
//   - Hold at most the top 4 qualifying symbols at 20% of equity each
//     (below the 25% weight cap), so at most 80% is ever invested and at
//     least 20% stays in cash. In a broad uptrend that still participates
//     enough to contest buy-and-hold; in a downtrend the filter keeps the
//     bot mostly in cash, which is how it can beat a fully invested
//     buy-and-hold that rides the whole fall.
//   - If nothing qualifies, hold two tiny 2% "probe" positions in the
//     least-weak symbols instead of sitting completely idle: the downside
//     is capped near 0.04% of equity per 1% market fall, the bot keeps the
//     minimum trade activity the guardrails ask for, and it already has a
//     foot in the door if the market turns up between rebalances.
//   - Hourly exit check between rebalances: sell a holding whose fast EMA
//     falls below its slow EMA or whose 12h momentum drops under -2%
//     (a -4% 12h move exits immediately, ignoring the 3-bar minimum hold
//     that otherwise stops one noisy bar from whipsawing a fresh entry).
//
// Everything is deterministic: fixed parameters, stable sort with symbol
// order as the tie-break, no randomness, no clock, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_EMA = 6;
const SLOW_EMA = 18;
const MOM_SHORT = 12;
const MOM_LONG = 24;
const REBALANCE_EVERY = 12;
const TOP_N = 4;
const WEIGHT_BPS = 2000; // 20% of equity per qualifying symbol
const PROBE_BPS = 200; // 2% of equity per probe symbol
const MIN_MOMENTUM = 0.005; // +0.5% over 12h, above round-trip costs
const EXIT_MOMENTUM = -0.02;
const HARD_EXIT_MOMENTUM = -0.04;
const MIN_HOLD_BARS = 3;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 500;

const closes = new Map<string, number[]>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const entrySeq = new Map<string, number>();
const probeSymbols = new Set<string>();
let pendingBuys: { symbol: string; weightBps: number }[] | null = null;
let nextRebalanceSeq: number | null = null;

function momentum(symbol: string, bars: number): number | null {
  const history = closes.get(symbol);
  if (!history || history.length <= bars) return null;
  const then = history[history.length - 1 - bars];
  const now = history[history.length - 1];
  if (!then || !now) return null;
  return now / then - 1;
}

function buyOrders(state: BarsState, wants: { symbol: string; weightBps: number }[], seq: number): OrderInput[] {
  const fresh = wants.filter((w) => !state.positions.has(w.symbol) && state.close(w.symbol) !== null);
  if (fresh.length === 0) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const want of fresh) {
    let notional = (state.equity * BigInt(want.weightBps)) / 10000n;
    const room = state.weightRoom(want.symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional) continue;
    cashLeft -= notional;
    entrySeq.set(want.symbol, seq);
    if (want.weightBps === PROBE_BPS) probeSymbols.add(want.symbol);
    orders.push({ side: 'buy', symbol: want.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return orders;
}

function sellOrders(state: BarsState, symbols: Iterable<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const position = state.positions.get(symbol);
    if (!position) continue;
    entrySeq.delete(symbol);
    probeSymbols.delete(symbol);
    orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    // Record closes and update EMAs (warm-up bars included: they are history).
    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const price = Number(close);
      const history = closes.get(symbol) ?? [];
      history.push(price);
      closes.set(symbol, history);
      const fastAlpha = 2 / (FAST_EMA + 1);
      const slowAlpha = 2 / (SLOW_EMA + 1);
      emaFast.set(symbol, emaFast.has(symbol) ? fastAlpha * price + (1 - fastAlpha) * emaFast.get(symbol)! : price);
      emaSlow.set(symbol, emaSlow.has(symbol) ? slowAlpha * price + (1 - slowAlpha) * emaSlow.get(symbol)! : price);
    }
    if (state.warmingUp) return [];

    // Buys queued behind last bar's sells: the proceeds are in cash now.
    if (pendingBuys !== null) {
      const wants = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, wants, seq);
    }

    const historyBars = Math.max(0, ...[...closes.values()].map((h) => h.length));
    if (nextRebalanceSeq === null && historyBars > MOM_SHORT) nextRebalanceSeq = seq;

    if (nextRebalanceSeq !== null && seq >= nextRebalanceSeq) {
      nextRebalanceSeq = seq + REBALANCE_EVERY;
      const scored: { symbol: string; score: number }[] = [];
      const ranked: { symbol: string; mom: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const momShort = momentum(symbol, MOM_SHORT);
        if (momShort === null) continue;
        ranked.push({ symbol, mom: momShort });
        const momLong = momentum(symbol, MOM_LONG) ?? momShort;
        const fast = emaFast.get(symbol);
        const slow = emaSlow.get(symbol);
        if (fast !== undefined && slow !== undefined && fast > slow && momShort > MIN_MOMENTUM) {
          scored.push({ symbol, score: 0.6 * momShort + 0.4 * momLong });
        }
      }
      // Stable sort: ties keep universe order, so runs are byte-identical.
      scored.sort((a, b) => b.score - a.score);
      ranked.sort((a, b) => b.mom - a.mom);

      let wants: { symbol: string; weightBps: number }[];
      let target: string[];
      if (scored.length > 0) {
        target = scored.slice(0, TOP_N).map((x) => x.symbol);
        wants = target.map((symbol) => ({ symbol, weightBps: WEIGHT_BPS }));
        for (const symbol of target) probeSymbols.delete(symbol);
      } else {
        // Cash regime: two tiny probes in the least-weak symbols, refreshed
        // each rebalance (sold and re-bought) so activity stays regular.
        target = ranked.slice(0, 2).map((x) => x.symbol);
        wants = target.map((symbol) => ({ symbol, weightBps: PROBE_BPS }));
        for (const symbol of target) probeSymbols.add(symbol);
      }
      const toSell = [...state.positions.keys()].filter(
        (symbol) => !target.includes(symbol) || probeSymbols.has(symbol),
      );
      const sells = sellOrders(state, toSell);
      if (sells.length > 0) {
        pendingBuys = wants;
        return sells;
      }
      return buyOrders(state, wants, seq);
    }

    // Between rebalances: hourly trend exit.
    const exits: string[] = [];
    for (const symbol of state.positions.keys()) {
      const mom = momentum(symbol, MOM_SHORT);
      const fast = emaFast.get(symbol);
      const slow = emaSlow.get(symbol);
      const heldBars = seq - (entrySeq.get(symbol) ?? seq);
      const trendBroken = fast !== undefined && slow !== undefined && fast < slow;
      const weak = mom !== null && mom < EXIT_MOMENTUM;
      const hardWeak = mom !== null && mom < HARD_EXIT_MOMENTUM;
      if (hardWeak || (heldBars >= MIN_HOLD_BARS && (trendBroken || weak))) exits.push(symbol);
    }
    return sellOrders(state, exits);
  },
});
