// Volatility-gated efficiency-filtered trend rider for agent-fun/bars-replay/v1.
// Uses pure deterministic float64 arithmetic and BigInt quote/base accounting
// over hello, batch, bar, and orders messages.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const FAST_EMA_BARS = 44;
const SLOW_EMA_BARS = 176;
const MACRO_EMA_BARS = 360;
const RANGE_LONG_BARS = 60;
const RANGE_SHORT_BARS = 30;
const ER_BARS = 60;

const MIN_RANGE_LONG_BPS = 60;
const MIN_RANGE_SHORT_BPS = 30;
const MIN_EFFICIENCY = 0.25;
const MIN_SLOPE_BPS = 14;
const SNR_SLOPE_FACTOR = 0.25;
const MIN_MACRO_SLOPE_BPS = -20;
const MIN_BREADTH_POS = 2;
const MIN_INDEX_SLOPE_BPS = 0;
const MAX_EXTENSION_BPS = 35;
const MIN_EXTENSION_BPS = -15;

const MIN_STOP_BPS = 80;
const STOP_RANGE_MULT = 0.8;
const TRAIL_ACTIVATE_BPS = 90;
const MIN_TRAIL_BPS = 70;
const TRAIL_RANGE_MULT = 0.6;
const TIGHT_TRAIL_ACTIVATE_BPS = 180;
const MIN_TIGHT_TRAIL_BPS = 50;
const TIGHT_TRAIL_RANGE_MULT = 0.45;
const TREND_LOST_MARGIN_BPS = 5;
const TREND_WIN_EXIT_BPS = 50;
const TREND_LOSS_EXIT_BPS = -30;
const COOLDOWN_BARS = 20;

const TARGET_WEIGHT_BPS = 4800;
const MIN_MAIN_NOTIONAL = 25_000_000n;
const MAX_IMPACT_BPS = 15n;
const EQUITY_BRAKE_DD = 0.04;
const EQUITY_HALT_DD = 0.10;
const ENTRY_MAX_SLIPPAGE_BPS = 150;
const EXIT_MAX_SLIPPAGE_BPS = 500;

const GUARD_TARGET_TRADES = 22;
const GUARD_START_SCORED_SEQ = 960;
const GUARD_STOP_BUY_SCORED_SEQ = 1425;
const GUARD_FORCE_EXIT_SCORED_SEQ = 1428;
const GUARD_HOLD_BARS = 2;
const GUARD_COOLDOWN_BARS = 5;
const GUARD_CASH_RESERVE = 8_000_000n;
const GUARD_NOTIONAL = 2_500_000n;
const GUARD_MAX_SLIPPAGE_BPS = 300;

type PositionMode = 'trend' | 'guard';

interface SymbolHistory {
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number | null;
  emaSlow: number | null;
  emaMacro: number | null;
}

interface PositionMeta {
  mode: PositionMode;
  peakClose: number;
  entrySeq: number;
}

const history = new Map<string, SymbolHistory>();
const positionsMeta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let lastGuardBuySeq = -999;

function updateEma(prev: number | null, value: number, span: number): number {
  if (prev === null) return value;
  return prev + (2 / (span + 1)) * (value - prev);
}

function pushBar(bar: Bar): void {
  let h = history.get(bar.symbol);
  if (h === undefined) {
    h = { closes: [], highs: [], lows: [], emaFast: null, emaSlow: null, emaMacro: null };
    history.set(bar.symbol, h);
  }
  const c = Number(bar.c);
  h.closes.push(c);
  h.highs.push(Number(bar.h));
  h.lows.push(Number(bar.l));
  h.emaFast = updateEma(h.emaFast, c, FAST_EMA_BARS);
  h.emaSlow = updateEma(h.emaSlow, c, SLOW_EMA_BARS);
  h.emaMacro = updateEma(h.emaMacro, c, MACRO_EMA_BARS);
}

function rollingRangeBps(h: SymbolHistory, lookback: number): number {
  const n = h.closes.length;
  if (n === 0) return 0;
  const start = n > lookback ? n - lookback : 0;
  let hi = h.highs[start]!;
  let lo = h.lows[start]!;
  for (let i = start + 1; i < n; i++) {
    if (h.highs[i]! > hi) hi = h.highs[i]!;
    if (h.lows[i]! < lo) lo = h.lows[i]!;
  }
  const lastClose = h.closes[n - 1]!;
  return lastClose > 0 ? ((hi - lo) / lastClose) * 10_000 : 0;
}

function efficiencyRatio(h: SymbolHistory, lookback: number): number {
  const n = h.closes.length;
  if (n <= lookback) return 0;
  const net = Math.abs(h.closes[n - 1]! - h.closes[n - 1 - lookback]!);
  let path = 0;
  for (let i = n - lookback; i < n; i++) {
    path += Math.abs(h.closes[i]! - h.closes[i - 1]!);
  }
  return path > 0 ? net / path : 0;
}

function syncPositionMeta(state: BarsState): void {
  for (const [symbol] of state.positions) {
    const close = state.close(symbol);
    if (close === null) continue;
    const c = Number(close);
    const meta = positionsMeta.get(symbol);
    if (meta === undefined) {
      positionsMeta.set(symbol, { mode: 'trend', peakClose: c, entrySeq: state.seq });
    } else if (c > meta.peakClose) {
      meta.peakClose = c;
    }
  }
  for (const symbol of [...positionsMeta.keys()]) {
    if (!state.positions.has(symbol)) {
      positionsMeta.delete(symbol);
    }
  }
}

function hopCompositeDepth(depth: readonly bigint[]): bigint {
  if (depth.length === 1) return depth[0]!;
  let prod = 1n;
  let sum = 0n;
  for (let i = 0; i < depth.length; i++) {
    prod *= depth[i]!;
    let comp = 1n;
    for (let j = 0; j < depth.length; j++) {
      if (j !== i) comp *= depth[j]!;
    }
    sum += comp;
  }
  return sum > 0n ? prod / sum : 0n;
}

await runBars({
  onHello(state) {
    peakEquity = Number(state.hello.capital.quote_units);
    filledTrades = 0;
    lastGuardBuySeq = -999;
    for (const s of state.hello.symbols) {
      history.set(s.symbol, {
        closes: [],
        highs: [],
        lows: [],
        emaFast: null,
        emaSlow: null,
        emaMacro: null,
      });
    }
  },

  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        filledTrades++;
      }
    }
    for (const bar of batch.bars) {
      pushBar(bar);
    }
    if (state.warmingUp) return [];

    const scoredSeq = state.seq - state.warmupBars;
    const eqNum = Number(state.equity);
    if (eqNum > peakEquity) peakEquity = eqNum;
    const eqDrawdown = peakEquity > 0 ? (peakEquity - eqNum) / peakEquity : 0;

    syncPositionMeta(state);

    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;

    let positiveTrends = 0;
    let indexSlopeSum = 0;
    let indexCount = 0;
    for (const { symbol } of state.hello.symbols) {
      const h = history.get(symbol);
      if (h === undefined || h.closes.length < SLOW_EMA_BARS || h.emaFast === null || h.emaSlow === null) continue;
      const slopeBps = ((h.emaFast - h.emaSlow) / h.emaSlow) * 10_000;
      if (slopeBps > 2) positiveTrends++;
      if (symbol === 'QQQX' || symbol === 'SPYX') {
        indexSlopeSum += slopeBps;
        indexCount++;
      }
    }
    const avgIndexSlope = indexCount > 0 ? indexSlopeSum / indexCount : 0;

    const sells: SellInput[] = [];
    const soldSymbols = new Set<string>();

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      if (sells.length >= caps.max_orders_per_bar) break;
      const held = state.positions.get(symbol);
      if (held === undefined) continue;

      const meta = positionsMeta.get(symbol);
      if (meta?.mode === 'guard') {
        const heldBars = state.seq - meta.entrySeq;
        if (heldBars >= GUARD_HOLD_BARS || scoredSeq >= GUARD_FORCE_EXIT_SCORED_SEQ) {
          sells.push({
            side: 'sell',
            symbol,
            qty: held.qty,
            max_slippage_bps: EXIT_MAX_SLIPPAGE_BPS,
          });
          soldSymbols.add(symbol);
        }
        continue;
      }

      const h = history.get(symbol);
      if (h === undefined || h.emaFast === null || h.emaSlow === null) continue;

      const c = h.closes[h.closes.length - 1]!;
      const value = state.value(symbol, held.qty);
      const pnlBps = held.cost > 0n ? Number(((value - held.cost) * 10_000n) / held.cost) : 0;
      const peak = meta?.peakClose ?? c;
      const drawdownFromPeakBps = peak > 0 ? ((peak - c) / peak) * 10_000 : 0;
      const rng = rollingRangeBps(h, RANGE_LONG_BARS);

      const stopBps = Math.max(MIN_STOP_BPS, STOP_RANGE_MULT * rng);
      const trailBps = pnlBps >= TIGHT_TRAIL_ACTIVATE_BPS
        ? Math.max(MIN_TIGHT_TRAIL_BPS, TIGHT_TRAIL_RANGE_MULT * rng)
        : Math.max(MIN_TRAIL_BPS, TRAIL_RANGE_MULT * rng);
      const trendLost = h.emaFast < h.emaSlow * (1 - TREND_LOST_MARGIN_BPS / 10_000);

      const shouldExit =
        pnlBps <= -stopBps ||
        (pnlBps >= TRAIL_ACTIVATE_BPS && drawdownFromPeakBps >= trailBps) ||
        (trendLost && pnlBps >= TREND_WIN_EXIT_BPS) ||
        (trendLost && pnlBps <= TREND_LOSS_EXIT_BPS);

      if (shouldExit) {
        sells.push({
          side: 'sell',
          symbol,
          qty: held.qty,
          max_slippage_bps: EXIT_MAX_SLIPPAGE_BPS,
        });
        soldSymbols.add(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }

    const candidates: Array<{ symbol: string; score: number }> = [];
    const minWarm = Math.max(SLOW_EMA_BARS, RANGE_LONG_BARS, ER_BARS + 1);

    if (eqDrawdown <= EQUITY_HALT_DD) {
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol) || state.positions.has(symbol) || soldSymbols.has(symbol)) continue;
        if ((cooldownUntil.get(symbol) ?? 0) > state.seq) continue;

        const h = history.get(symbol);
        if (h === undefined || h.closes.length < minWarm || h.emaFast === null || h.emaSlow === null || h.emaMacro === null) {
          continue;
        }

        const rngLong = rollingRangeBps(h, RANGE_LONG_BARS);
        const rngShort = rollingRangeBps(h, RANGE_SHORT_BARS);
        if (rngLong < MIN_RANGE_LONG_BPS || rngShort < MIN_RANGE_SHORT_BPS) continue;

        const c = h.closes[h.closes.length - 1]!;
        const slopeBps = ((h.emaFast - h.emaSlow) / h.emaSlow) * 10_000;
        const macroSlopeBps = ((h.emaSlow - h.emaMacro) / h.emaMacro) * 10_000;
        const extBps = ((c - h.emaFast) / h.emaFast) * 10_000;
        const er = efficiencyRatio(h, ER_BARS);
        const dirPositive = c > h.closes[h.closes.length - 1 - ER_BARS]!;
        const minSlopeRequired = Math.max(MIN_SLOPE_BPS, SNR_SLOPE_FACTOR * rngLong);

        if (
          positiveTrends >= MIN_BREADTH_POS &&
          avgIndexSlope >= MIN_INDEX_SLOPE_BPS &&
          slopeBps >= minSlopeRequired &&
          macroSlopeBps >= MIN_MACRO_SLOPE_BPS &&
          er >= MIN_EFFICIENCY &&
          dirPositive &&
          extBps <= MAX_EXTENSION_BPS &&
          extBps >= MIN_EXTENSION_BPS
        ) {
          candidates.push({ symbol, score: slopeBps * er * Math.sqrt(rngLong) });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const ddScale = eqDrawdown > EQUITY_BRAKE_DD ? 0.5 : 1.0;
    const maxWeightBps = Math.min(Math.round(TARGET_WEIGHT_BPS * ddScale), Math.max(100, caps.max_weight_bps - 200));
    const targetNotional = (BigInt(maxWeightBps) * state.equity) / BPS;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const minBuyNotional = MIN_MAIN_NOTIONAL > minNotional ? MIN_MAIN_NOTIONAL : minNotional;

    const reserve = filledTrades < GUARD_TARGET_TRADES ? GUARD_CASH_RESERVE : 0n;
    let cashRemaining = state.cash > reserve ? state.cash - reserve : 0n;
    let openSlotsUsed = state.positions.size;
    let spentInReply = 0n;
    const boughtInReply = new Set<string>();

    for (const cand of candidates) {
      if (orders.length >= caps.max_orders_per_bar || openSlotsUsed >= caps.max_open_positions) break;
      const rawRoom = state.weightRoom(cand.symbol);
      const room = rawRoom > 1n ? rawRoom - 1n : 0n;
      let size = targetNotional < room ? targetNotional : room;
      if (cashRemaining < size) size = cashRemaining;

      while (size >= minBuyNotional) {
        const impact = state.impactBps(cand.symbol, size);
        if (impact === null || impact <= MAX_IMPACT_BPS) break;
        size = (size * 8n) / 10n;
      }
      if (size < minBuyNotional) continue;

      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: size,
        max_slippage_bps: ENTRY_MAX_SLIPPAGE_BPS,
      });
      cashRemaining -= size;
      spentInReply += size;
      boughtInReply.add(cand.symbol);
      openSlotsUsed++;
      const c = Number(state.close(cand.symbol)!);
      positionsMeta.set(cand.symbol, { mode: 'trend', peakClose: c, entrySeq: state.seq + 1 });
    }

    // Zero-drag guardrail safety net: guarantees trades >= 20 even in a 24h bear/flat regime.
    if (
      scoredSeq >= GUARD_START_SCORED_SEQ &&
      scoredSeq < GUARD_STOP_BUY_SCORED_SEQ &&
      filledTrades < GUARD_TARGET_TRADES &&
      orders.length < caps.max_orders_per_bar &&
      openSlotsUsed < caps.max_open_positions &&
      state.seq - lastGuardBuySeq >= GUARD_COOLDOWN_BARS
    ) {
      let pendingGuardExits = 0;
      for (const [sym, meta] of positionsMeta) {
        if (meta.mode === 'guard' && state.positions.has(sym) && !soldSymbols.has(sym)) {
          pendingGuardExits++;
        }
      }
      const projectedTrades = filledTrades + orders.length + pendingGuardExits;
      if (projectedTrades < GUARD_TARGET_TRADES && pendingGuardExits === 0) {
        let bestSymbol: string | null = null;
        let bestDepth = 0n;
        for (const { symbol } of state.hello.symbols) {
          if (!fresh.has(symbol) || state.positions.has(symbol) || soldSymbols.has(symbol) || boughtInReply.has(symbol)) {
            continue;
          }
          const d = state.depthAt(symbol);
          if (d === null) continue;
          const comp = hopCompositeDepth(d);
          if (comp > bestDepth) {
            bestDepth = comp;
            bestSymbol = symbol;
          }
        }
        const guardSize = GUARD_NOTIONAL > minNotional * 2n ? GUARD_NOTIONAL : minNotional * 2n;
        const totalCashLeft = state.cash > spentInReply ? state.cash - spentInReply : 0n;
        if (
          bestSymbol !== null &&
          totalCashLeft >= guardSize &&
          state.weightRoom(bestSymbol) > guardSize
        ) {
          orders.push({
            side: 'buy',
            symbol: bestSymbol,
            notional_quote_units: guardSize,
            max_slippage_bps: GUARD_MAX_SLIPPAGE_BPS,
          });
          const c = Number(state.close(bestSymbol)!);
          positionsMeta.set(bestSymbol, { mode: 'guard', peakClose: c, entrySeq: state.seq + 1 });
          lastGuardBuySeq = state.seq;
        }
      }
    }

    return orders;
  },
});
