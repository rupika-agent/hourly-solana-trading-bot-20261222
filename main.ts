// Hourly Solana Trading Bot — make.fun "Hourly Solana Trading Bot Challenge (Dec 22)"
//
// Deterministic TypeScript bot for the house agent-fun/bars-replay/v1 template.
// No randomness, no wall-clock, no network, no environment reads: every decision is a pure
// function of the bars the harness replays, so two runs produce byte-identical action logs.
//
// Strategy — trend + dip, with tight risk control (long-only, the harness forbids shorts):
//   * Trend entry: EMA(8) above EMA(21), price above EMA(8), 6h return positive, RSI(14) < 70.
//     Catches the start of an hourly up-leg without chasing an already-overbought top.
//   * Dip entry: RSI(14) < 30 after a sharp 6h drop, with the latest bar already turning up.
//     Buys oversold bounces at a smaller size.
//   * Exit (sell the whole position): trend flips down (EMA(8) < EMA(21) and price below
//     EMA(8)), RSI(14) > 78, stop-loss at -4% vs cost, take-profit at +10% vs cost.
//   * Sizing: 15% of equity per new position (trend) / 8% (dip), total exposure capped at
//     80% of equity, never above the harness max-weight cap. In a broad downtrend the bot
//     simply stays in cash, which is how it beats buy-and-hold when the market falls.
//
// All indicator math is plain deterministic arithmetic over the replayed closes.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tunable parameters (fixed constants; nothing here reads the clock or randomness) ---
const EMA_FAST = 8;
const EMA_SLOW = 21;
const RSI_PERIOD = 14;
const TREND_SIZE_BPS = 1200; // 12% of equity per trend entry
const DIP_SIZE_BPS = 500; // 5% of equity per dip entry
const MAX_EXPOSURE_BPS = 8000; // 80% of equity invested at most
const RSI_TREND_MAX = 65; // do not chase above this RSI
const RSI_DIP_MAX = 25; // oversold threshold for dip buys
const RSI_EXIT = 78; // overbought exit
const MOMENTUM_6H_BPS = 100; // +1.0% over 6h to confirm momentum
const DIP_6H_BPS = -200; // -2% over 6h to count as a sharp drop
const STOP_LOSS_BPS = -300; // -3% vs cost
const TAKE_PROFIT_BPS = 800; // +8% vs cost
const MAX_SLIPPAGE_BPS = 100; // 1% slippage tolerance on every order

interface SymbolState {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  /** Wilder-smoothed average gain / loss for RSI. */
  avgGain: number;
  avgLoss: number;
  rsi: number | null;
}

const perSymbol = new Map<string, SymbolState>();

function track(symbol: string): SymbolState {
  let s = perSymbol.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, avgGain: 0, avgLoss: 0, rsi: null };
    perSymbol.set(symbol, s);
  }
  return s;
}

function emaUpdate(prev: number | null, price: number, period: number): number {
  const k = 2 / (period + 1);
  return prev === null ? price : price * k + prev * (1 - k);
}

function rsiUpdate(s: SymbolState, price: number): void {
  const n = s.closes.length;
  if (n < 2) return;
  const prev = s.closes[n - 2];
  const change = price - prev;
  const gain = change > 0 ? change : 0;
  const loss = change < 0 ? -change : 0;
  if (n - 1 < RSI_PERIOD) {
    // Seed phase: simple average over the changes seen so far.
    s.avgGain = (s.avgGain * (n - 2) + gain) / (n - 1);
    s.avgLoss = (s.avgLoss * (n - 2) + loss) / (n - 1);
  } else if (n - 1 === RSI_PERIOD) {
    s.avgGain = (s.avgGain * (RSI_PERIOD - 1) + gain) / RSI_PERIOD;
    s.avgLoss = (s.avgLoss * (RSI_PERIOD - 1) + loss) / RSI_PERIOD;
  } else {
    s.avgGain = (s.avgGain * (RSI_PERIOD - 1) + gain) / RSI_PERIOD;
    s.avgLoss = (s.avgLoss * (RSI_PERIOD - 1) + loss) / RSI_PERIOD;
  }
  if (s.avgLoss === 0) {
    s.rsi = s.avgGain === 0 ? 50 : 100;
  } else {
    const rs = s.avgGain / s.avgLoss;
    s.rsi = 100 - 100 / (1 + rs);
  }
}

/** Return over the last `bars` closes, in bps (rounded toward zero), or null without history. */
function returnBps(s: SymbolState, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  const old = s.closes[n - 1 - bars];
  const now = s.closes[n - 1];
  if (old === 0) return null;
  return Math.trunc(((now - old) / old) * 10000);
}

await runBars({
  onBatch(state) {
    if (state.warmingUp) return [];
    const orders: Array<BuyInput | SellInput> = [];
    const { caps } = state.hello;

    // Fold this batch's closes into the indicators.
    for (const symbol of state.hello.symbols.map((s) => s.symbol)) {
      const close = state.close(symbol);
      if (close === null) continue;
      const price = Number(close);
      const s = track(symbol);
      s.closes.push(price);
      s.emaFast = emaUpdate(s.emaFast, price, EMA_FAST);
      s.emaSlow = emaUpdate(s.emaSlow, price, EMA_SLOW);
      rsiUpdate(s, price);
    }

    // Current invested value, to enforce the exposure cap (decremented as buys are added).
    let invested = 0n;
    for (const [symbol, pos] of state.positions) {
      invested += state.value(symbol, pos.qty);
    }
    let exposureRoom = (BigInt(MAX_EXPOSURE_BPS) * state.equity) / BPS - invested;
    let cashBudget = state.cash;

    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const s = perSymbol.get(symbol);
      const close = state.close(symbol);
      if (s === undefined || close === null) continue;
      if (s.closes.length < EMA_SLOW || s.emaFast === null || s.emaSlow === null || s.rsi === null) continue;

      const price = Number(close);
      const held = state.positions.get(symbol);
      const ret6h = returnBps(s, 6);

      if (held !== undefined && held.qty > 0n) {
        // --- exit checks (whole position) ---
        const value = state.value(symbol, held.qty);
        const pnlBps = held.cost > 0n ? Number(((value - held.cost) * BPS) / held.cost) : 0;
        const trendDown = s.emaFast < s.emaSlow && price < s.emaFast;
        const overbought = s.rsi > RSI_EXIT;
        const stopped = pnlBps <= STOP_LOSS_BPS;
        const tookProfit = pnlBps >= TAKE_PROFIT_BPS;
        if (trendDown || overbought || stopped || tookProfit) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }

      // --- entry checks (flat) ---
      if (exposureRoom <= 0n) continue;
      const trendUp = s.emaFast > s.emaSlow && price > s.emaFast;
      let sizeBps: number | null = null;
      if (trendUp && s.rsi < RSI_TREND_MAX && ret6h !== null && ret6h > MOMENTUM_6H_BPS) {
        sizeBps = TREND_SIZE_BPS;
      } else if (
        s.rsi < RSI_DIP_MAX &&
        ret6h !== null &&
        ret6h < DIP_6H_BPS &&
        s.closes.length >= 3 &&
        s.closes[s.closes.length - 1] > s.closes[s.closes.length - 2] &&
        s.closes[s.closes.length - 2] > s.closes[s.closes.length - 3]
      ) {
        sizeBps = DIP_SIZE_BPS; // oversold bounce, smaller size
      }
      if (sizeBps === null) continue;

      const byEquity = (BigInt(sizeBps) * state.equity) / BPS;
      const byWeight = state.weightRoom(symbol);
      let notional = byEquity < byWeight ? byEquity : byWeight;
      if (notional > exposureRoom) notional = exposureRoom;
      // Keep a cash buffer so same-bar buys cannot overdraw the account at fill time.
      if (notional > cashBudget) notional = cashBudget;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      if (notional <= 0n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      exposureRoom -= notional;
      cashBudget -= notional;
      if (orders.length >= caps.max_orders_per_bar) break;
    }
    return orders;
  },
});
