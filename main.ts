// Multi-symbol hourly momentum with a soft absolute-trend penalty
// (agent-fun/bars-replay/v1, long-only, 25% max weight, next-open fills).
//
// The universe spans majors and memecoins (SOL, WETH, JITOSOL, RAY, WIF,
// FARTCOIN, POPCAT in the house template), whose hourly volatilities differ
// by roughly 2-3x, so scores are volatility-adjusted: momentum over 6/18/36
// bars per sqrt(hour), divided by trailing hourly volatility. The bot holds
// the top 4 by that score, rebalancing every 12 bars from a first selection
// on bar 6, with hysteresis for incumbents ranked 5th.
//
// Instead of a hard gate, a selected name whose own score is not positive is
// held at half weight (soft gate): it may still be the least-bad diversifier,
// but it does not get a full allocation while its own trend points down, and
// the freed weight stays in cash. Total exposure also follows the market
// regime, E = clamp(0.88 + 8 * marketReturn, 0.25, 1), with a drawdown guard
// capping exposure at 45% / 25% after 7% / 12% equity drawdowns.
//
// Rank-tilted weights (30/27/23/20) are water-filled under a 24% cap. A held
// name down over 7% in 6 bars is sold between rebalances. Sells go out on the
// rebalance bar and replacement buys the next bar; buy slippage is capped at
// 400 bps, sells are uncapped. If fewer than 8 orders have been sent by bar
// 30, rebalances true-up weights with a 1.5% band for the trade guardrail.
//
// Deterministic: no clock, randomness or environment reads; ties break by
// universe order.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const FIRST_SELECTION_BAR = 6;
const REBALANCE_EVERY = 12;
const HORIZONS: ReadonlyArray<readonly [number, number]> = [
  [6, 0.3],
  [18, 0.45],
  [36, 0.25],
];
const HYSTERESIS = 0.15;
const EXPOSURE_BASE = 0.88;
const EXPOSURE_SLOPE = 8;
const EXPOSURE_MIN = 0.25;
const SOFT_GATE = 0.5;
const MAX_WEIGHT = 0.24;
const RANK_TILT = [0.3, 0.27, 0.23, 0.2];
const TOP_UP_BAND = 0.09;
const REGIME_TRIM_GAP = 0.3;
const STOP_RET6 = -0.07;
const BUY_MAX_SLIPPAGE_BPS = 400;
const SELL_MAX_SLIPPAGE_BPS = 10_000;
const MIN_TRADES = 8;
const FORCE_FROM_BAR = 30;
const FORCE_BAND = 0.015;

const history = new Map<string, (number | null)[]>();
let tradeableBar = -1;
let nextRebalance = FIRST_SELECTION_BAR;
let pendingBuys: { target: Map<string, number>; force: boolean } | null = null;
let ordersSent = 0;
let peakEquity = 0;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    const close = state.close(symbol);
    closes.push(close === null ? null : Number(close));
    history.set(symbol, closes);
  }
}

function trailingReturn(symbol: string, bars: number): { ret: number; used: number } | null {
  const closes = history.get(symbol);
  if (closes === undefined || closes.length < 2) return null;
  const used = Math.min(bars, closes.length - 1);
  if (used < 3) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - used];
  if (now == null || then == null || then <= 0) return null;
  return { ret: now / then - 1, used };
}

function volatility(symbol: string): number {
  const closes = history.get(symbol) ?? [];
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    const a = closes[i - 1];
    const b = closes[i];
    if (a != null && b != null && a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

interface Analysis {
  target: Map<string, number>;
  exposure: number;
  scores: Map<string, number>;
}

function analyze(state: BarsState): Analysis {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const scores = new Map<string, number>();
  const marketRets: number[] = [];
  for (const symbol of symbols) {
    let weighted = 0;
    let weightSum = 0;
    for (const [bars, weight] of HORIZONS) {
      const r = trailingReturn(symbol, bars);
      if (r !== null) {
        weighted += (weight * r.ret) / Math.sqrt(r.used);
        weightSum += weight;
      }
    }
    scores.set(symbol, weightSum > 0 ? weighted / weightSum / volatility(symbol) : 0);
    const market = trailingReturn(symbol, 18);
    if (market !== null) marketRets.push(market.ret);
  }
  const marketRet = marketRets.length > 0 ? marketRets.reduce((s, r) => s + r, 0) / marketRets.length : 0;

  let exposure = Math.min(1, Math.max(EXPOSURE_MIN, EXPOSURE_BASE + EXPOSURE_SLOPE * marketRet));
  const equity = Number(state.equity);
  if (peakEquity > 0 && equity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.12) exposure = Math.min(exposure, 0.25);
    else if (drawdown > 0.07) exposure = Math.min(exposure, 0.45);
  }

  const ranked = [...symbols].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0));
  let top = ranked.slice(0, TOP_N);
  if (ranked.length > TOP_N) {
    const cutoff = scores.get(ranked[TOP_N - 1]!) ?? 0;
    for (const held of state.positions.keys()) {
      const rank = ranked.indexOf(held);
      if (rank === TOP_N && (scores.get(held) ?? 0) >= cutoff - HYSTERESIS && !top.includes(held)) {
        const weakestNewcomer = [...top].reverse().find((s) => !state.positions.has(s));
        if (weakestNewcomer !== undefined) top[top.indexOf(weakestNewcomer)] = held;
      }
    }
    top = [...top].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0));
  }

  const tilt = top.map((_, i) => RANK_TILT[i] ?? 0.18);
  const weights = new Array<number>(top.length).fill(0);
  let remaining = Math.min(exposure, MAX_WEIGHT * top.length);
  let open = top.map((_, i) => i);
  while (remaining > 1e-9 && open.length > 0) {
    const tiltSum = open.reduce((s, i) => s + tilt[i]!, 0);
    const stillOpen: number[] = [];
    let spent = 0;
    for (const i of open) {
      const share = (remaining * tilt[i]!) / tiltSum;
      const room = MAX_WEIGHT - weights[i]!;
      const add = Math.min(share, room);
      weights[i]! += add;
      spent += add;
      if (room - add > 1e-9) stillOpen.push(i);
    }
    remaining -= spent;
    if (stillOpen.length === open.length && spent <= 1e-12) break;
    open = stillOpen;
  }
  const target = new Map<string, number>();
  top.forEach((symbol, i) => {
    let weight = weights[i]!;
    // Soft gate: halve (do not zero) a name whose own trend is not positive.
    if ((scores.get(symbol) ?? 0) <= 0) weight *= SOFT_GATE;
    target.set(symbol, weight);
  });
  return { target, exposure, scores };
}

function currentWeight(state: BarsState, symbol: string): number {
  const equity = Number(state.equity);
  if (equity <= 0) return 0;
  const position = state.positions.get(symbol);
  if (position === undefined) return 0;
  return Number(state.value(symbol, position.qty)) / equity;
}

function buyOrders(state: BarsState, target: Map<string, number>, force: boolean): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) * 2;
  let cashLeft = Number(state.cash) * 0.999;
  const orders: OrderInput[] = [];
  for (const [symbol, want] of target) {
    const r6 = trailingReturn(symbol, 6);
    if (!state.positions.has(symbol) && r6 !== null && r6.used >= 6 && r6.ret < STOP_RET6) continue;
    const have = currentWeight(state, symbol);
    const isNew = !state.positions.has(symbol);
    if (!isNew && want - have <= (force ? FORCE_BAND : TOP_UP_BAND)) continue;
    const notional = Math.min((want - have) * equity, cashLeft, Number(state.weightRoom(symbol)) * 0.99);
    if (notional < minNotional) continue;
    cashLeft -= notional;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(notional)),
      max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const position = state.positions.get(symbol);
  if (position === undefined || position.qty <= 0n) return null;
  const qty =
    fraction >= 1 ? position.qty : (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
  if (qty <= 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];
    tradeableBar++;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (tradeableBar === 0) {
      const historyBars = history.get(state.hello.symbols[0]!.symbol)?.length ?? 0;
      nextRebalance = historyBars >= 13 ? 0 : FIRST_SELECTION_BAR;
    }

    if (pendingBuys !== null) {
      const { target, force } = pendingBuys;
      pendingBuys = null;
      const orders = buyOrders(state, target, force);
      ordersSent += orders.length;
      return orders;
    }

    if (tradeableBar >= nextRebalance) {
      nextRebalance = tradeableBar + REBALANCE_EVERY;
      const { target, exposure, scores } = analyze(state);
      const force = ordersSent < MIN_TRADES && tradeableBar >= FORCE_FROM_BAR;
      const orders: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        if (!target.has(symbol)) {
          const order = sellOrder(state, symbol, 1);
          if (order !== null) orders.push(order);
        } else if (force) {
          const excess = currentWeight(state, symbol) - (target.get(symbol) ?? 0);
          if (excess > FORCE_BAND) {
            const order = sellOrder(state, symbol, excess / currentWeight(state, symbol));
            if (order !== null) orders.push(order);
          }
        }
      }
      let invested = 0;
      for (const symbol of state.positions.keys()) {
        if (!orders.some((o) => o.symbol === symbol)) invested += currentWeight(state, symbol);
      }
      if (invested > exposure + REGIME_TRIM_GAP) {
        const weakestFirst = [...target.keys()]
          .filter((s) => state.positions.has(s) && !orders.some((o) => o.symbol === s))
          .sort((a, b) => (scores.get(a) ?? 0) - (scores.get(b) ?? 0));
        for (const symbol of weakestFirst) {
          if (invested <= exposure + REGIME_TRIM_GAP / 2) break;
          const order = sellOrder(state, symbol, 1);
          if (order !== null) {
            orders.push(order);
            invested -= currentWeight(state, symbol);
            target.delete(symbol);
          }
        }
      }
      ordersSent += orders.length;
      if (orders.length > 0) {
        pendingBuys = { target, force };
        return orders;
      }
      const buys = buyOrders(state, target, force);
      ordersSent += buys.length;
      return buys;
    }

    const orders: OrderInput[] = [];
    for (const symbol of state.positions.keys()) {
      const r6 = trailingReturn(symbol, 6);
      if (r6 !== null && r6.used >= 6 && r6.ret < STOP_RET6) {
        const order = sellOrder(state, symbol, 1);
        if (order !== null) orders.push(order);
      }
    }
    ordersSent += orders.length;
    return orders;
  },
});
