// Northstar Drift — a staged trend bot for the Stocks Race 24h bounty.
//
// Design, learned from grading three earlier variants on the dev window:
//   - The tape's moves are slow multi-hour drifts plus one mid-window rally
//     (NVDAX peaked +418 bps, TSLAX +289 bps, then both faded most of it
//     back), while a full round trip costs ~42 bps. Fast EMA chasing lost
//     $24 to fees (75 trades, 13% win rate); slow trend confirmation still
//     lost $7 by buying the top of each drift; buying-and-holding everything
//     made only ~$1.
//   - What works is to be invested by default and trade around the core in
//     small pieces: buy each symbol in 5 tranches of 5% of equity (20 buys,
//     the same total cost as buying whole, since fees are proportional to
//     notional), trim a third of a position when it is up 250 bps and another
//     third at 400 bps — locking the rally's peak before the fade gives it
//     back — and never top a symbol up again once it has been trimmed, so a
//     trim is a one-way lock, not a round trip. A 400 bps trailing stop and a
//     300 bps 60-bar crash exit protect the rest; a symbol that hits one is
//     done for the window (no re-entry churn). On the dev window this grades
//     about +$9.5 with 29 fills and 0.9% max drawdown.
// Long only, no leverage, fully deterministic: every decision is a pure
// function of the bars seen so far, with no clock, no randomness and no
// environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const BPS = 10000n;

// Trend lengths (bars): fast EMA over ~30 minutes, slow EMA over ~2 hours.
// They only gate entries (keep out of a falling market), never trigger exits.
const FAST_N = 30n;
const SLOW_N = 120n;
// Entry gate: not (fast below slow with a falling 60-bar tape) and the 60-bar
// tape not worse than -50 bps. A 60-bar rise is NOT required to buy: waiting
// for one meant buying the top of each drift instead of riding it.
const ENTER_RET60_FLOOR_BPS = -50n;
// Each symbol is built in this many tranches of TARGET_WEIGHT / TRANCHES.
const TRANCHES = 5n;
const TARGET_WEIGHT_BPS = 2500n;
// Bars between two buys of the same symbol.
const BUY_GAP_BARS = 30;
// Trims: sell a third of the position at this gain above cost, and a third
// more (half of what is left) at this higher gain. After any trim the symbol
// is never topped up again: the trim locks profit one way.
const TRIM1_BPS = 250n;
const TRIM2_BPS = 400n;
// Protective full exit: this far below the peak since entry, or a 60-bar
// fall this deep. A symbol that exits this way is not re-entered.
const TRAIL_BPS = 400n;
const CRASH_RET60_BPS = -300n;
// Slippage allowance vs the latest close; fills land ~5 bps + impact away.
const MAX_SLIPPAGE_BPS = 150;

interface SymState {
  closes: bigint[];
  emaFast: bigint | null;
  emaSlow: bigint | null;
  peak: bigint | null;
  heldBars: number;
  lastBuySeq: number;
  trimsDone: number;
  trimmed: boolean;
  dead: boolean;
}

const per: Map<string, SymState> = new Map();
for (const s of SYMBOLS) {
  per.set(s, {
    closes: [], emaFast: null, emaSlow: null, peak: null, heldBars: 0,
    lastBuySeq: -1000000, trimsDone: 0, trimmed: false, dead: false,
  });
}

function retBps(now: bigint, then: bigint): bigint {
  if (then <= 0n) return 0n;
  return ((now - then) * BPS) / then;
}

function emaStep(prev: bigint | null, close: bigint, n: bigint): bigint {
  if (prev === null) return close;
  // EMA with alpha = 2 / (n + 1), in exact integer arithmetic.
  return prev + ((close - prev) * 2n) / (n + 1n);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    // Only trade a symbol whose bar actually closed in this batch: a missing
    // bar leaves state.close() stale, and a stale close must never trigger a
    // trade (the fill would land a minute later on a price we never saw).
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    // Cash the buys of this reply may spend together.
    let spendable = state.cash;

    for (const sym of SYMBOLS) {
      if (!fresh.has(sym)) continue;
      const st = per.get(sym)!;
      const close = state.close(sym);
      if (close === null) continue;
      const pos = state.positions.get(sym);
      const qty = pos?.qty ?? 0n;

      // Fold the new close into the per-symbol tape.
      st.closes.push(close);
      if (st.closes.length > 250) st.closes.shift();
      st.emaFast = emaStep(st.emaFast, close, FAST_N);
      st.emaSlow = emaStep(st.emaSlow, close, SLOW_N);
      if (qty > 0n) {
        st.heldBars += 1;
        if (st.peak === null || close > st.peak) st.peak = close;
      }

      const hist = st.closes;
      const ret60 = hist.length > 60 ? retBps(close, hist[hist.length - 61]) : 0n;
      const trendDown = st.emaFast !== null && st.emaSlow !== null && st.emaFast < st.emaSlow;
      const falling = trendDown && ret60 <= 0n;
      const tapeBad = ret60 <= ENTER_RET60_FLOOR_BPS;

      if (qty > 0n && pos !== undefined) {
        // --- held position: protective exit, trims, top-up ---
        const cost = pos.cost;
        const value = state.value(sym, qty);
        const gainBps = cost > 0n ? ((value - cost) * BPS) / cost : 0n;
        const trailBps = st.peak !== null && st.peak > 0n ? ((st.peak - close) * BPS) / st.peak : 0n;
        if (trailBps >= TRAIL_BPS || ret60 <= CRASH_RET60_BPS) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.peak = null;
          st.heldBars = 0;
          st.dead = true;
          continue;
        }
        if (st.trimsDone === 0 && gainBps >= TRIM1_BPS) {
          const sellQty = qty / 3n;
          if (sellQty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            st.trimsDone = 1;
            st.trimmed = true;
          }
        } else if (st.trimsDone === 1 && gainBps >= TRIM2_BPS) {
          const sellQty = qty / 2n;
          if (sellQty > 0n) {
            orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            st.trimsDone = 2;
            st.trimmed = true;
          }
        }
        // Top up toward the 25% target, one tranche at a time, unless this
        // symbol has been trimmed (a trim is a one-way lock) or the tape is
        // falling. Sells of this reply never fund its buys: spendable is
        // cash on hand only.
        if (!st.trimmed && !falling && !tapeBad && hist.length >= 31 && state.seq - st.lastBuySeq >= BUY_GAP_BARS) {
          const target = (state.equity * TARGET_WEIGHT_BPS) / BPS;
          const cur = value;
          if (cur < target - 1000000n) {
            let notional = target / TRANCHES;
            if (target - cur < notional) notional = target - cur;
            if (notional > spendable) notional = spendable;
            if (notional >= 1000000n) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
              spendable -= notional;
              st.lastBuySeq = state.seq;
            }
          }
        }
        continue;
      }

      // --- flat symbol: first tranche, unless dead or the tape is falling ---
      if (st.dead) continue;
      if (state.seq - st.lastBuySeq < BUY_GAP_BARS) continue;
      if (hist.length < 31) continue;
      if (falling || tapeBad) continue;
      const target = (state.equity * TARGET_WEIGHT_BPS) / BPS;
      let notional = target / TRANCHES;
      if (notional > spendable) notional = spendable;
      if (notional < 1000000n) continue; // below the 1 USDC minimum notional
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spendable -= notional;
      st.lastBuySeq = state.seq;
      st.peak = close;
      st.heldBars = 0;
      st.trimsDone = 0;
      st.trimmed = false;
    }
    return orders;
  },
});
