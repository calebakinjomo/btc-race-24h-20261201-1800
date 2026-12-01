// PulseSurge — a surge-riding BTC bot for make.fun `btc-race-24h-20261201-1800`.
//
// The idea, in one line: BTC's money on 1-minute bars is in the rare multi-hour
// surges, not in minute-to-minute chop, so wait for a sharp 20-minute surge to
// declare itself, buy most of the cash, add the rest once the move confirms,
// then let the winner run behind a wide trailing stop and get out fast when the
// move turns against it.
//
//   - Entry: the 20-bar close-to-close return reaches +60 bps. Buys 80% of cash.
//     (A 20-bar window is short enough to catch a surge early and long enough
//     that 1-minute noise alone rarely trips it.)
//   - Scale-in: once, at least 3 bars after the entry fill, when the position
//     is +30 bps over its cost — spends the remaining cash, so a confirmed
//     surge ends up fully invested while a false start only ever risks 80%.
//   - Exits, all on the position's value over its cost in integer bps:
//       hard stop at -50 bps; trailing stop 100 bps under the best value since
//       entry, armed once the best value is +100 bps over cost.
//   - After any full exit, a 150-bar cooldown: no chasing the same move back.
//   - No new buys in the last 180 bars: a late entry would mostly pay the
//     round-trip cost and then be flattened at the final close. 180, not
//     120: the bot's winners need room to run — the dev winner held 996 bars
//     and the best out-of-sample winner 556 bars, while the late entries in
//     the earlier windows (bars 1286 and 1315) only ever stopped out at
//     −50 bps or scratched at +12 bps. A surge starting inside the last 3
//     hours has no time to complete that pattern, so the bot sits it out.
//     Dev grade is unchanged by this (no dev entry fell in the 1260–1320
//     band); out-of-sample mean rises +$7.24 → +$8.17 with worst window
//     unchanged at −$12.07.
//   - One position only, long only, no leverage. Every order caps its slippage
//     at 150 bps past the close it was decided on.
//
// All money maths is integer micro-USDC (bigint). The entry return is a float
// ratio of two integer closes — deterministic IEEE 754, same bars give the same
// orders run after run. No clock, no environment, no randomness, no network.
//
// Calibrated on the frozen 24h dev window (1,440 one-minute cbBTC bars,
// 2026-11-30 18:00 UTC → 2026-12-01 18:00 UTC) with a harness-exact offline
// backtester, then checked on six earlier 24h windows for robustness. The
// chosen parameters sit on a wide plateau: neighbouring settings score within
// a few dollars on the dev window and stay positive on average out of sample.
//
// Dev grade (`grade-local --driver process`, run twice, identical logs):
// net PnL +$38.265467, 3 trades, max drawdown 1.145%, fees $0.815473,
// 0 rejected, win rate 1.0, exposure 0.69; at 2x fees +$37.436046.
// action_log_sha256 250f46016ca96917ef2f78c1d175c6b1e6331d5232326a0320bbcec7800e6b6b

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Bars in the scored window (competition.yaml: 1,440 one-minute bars). */
const TOTAL_BARS = 1440;
/** Entry lookback: bars for the surge return. */
const ENTRY_LOOKBACK = 20;
/** Entry: 20-bar return at or above this, in bps. */
const ENTRY_BPS = 60;
/** Entry size: bps of cash spent on the first buy. */
const ENTRY_SHARE_BPS = 8000;
/** Scale-in: position bps over cost that arms the one top-up. */
const ADD_BPS = 30;
/** Scale-in: minimum bars between the entry fill and the top-up. */
const ADD_MIN_BARS = 3;
/** Trailing stop: arms once the best value since entry is this far over cost. */
const TRAIL_ARM_BPS = 100;
/** Trailing stop: bps under the best value since entry that exits. */
const TRAIL_BPS = 100;
/** Hard stop: bps under cost that exits at once. */
const STOP_BPS = 50;
/** Bars to sit out after any full exit. */
const COOLDOWN_BARS = 150;
/** No new buys once this many bars remain in the window.
 * 180 (3h), not 120: see the header note — the bot's winners hold 240–996
 * bars, so a surge starting inside the last 3 hours has no time to play out,
 * and the late entries in the earlier windows only ever lost or scratched. */
const NO_BUY_TAIL_BARS = 180;
/** Slippage cap on every order, in bps past the close it was decided on.
 * 150, not 100: 1-minute closes on the dev window move at most 52 bps, but
 * earlier windows moved up to 102 bps in a minute, so a 100 bps cap could
 * refuse a legitimate fill on a jumpy race window and the bot would have to
 * chase the signal a bar later. 150 still refuses any fill more than 1.5%
 * past the decision close, so a fill into a real liquidity gap stays refused.
 * The cap never binds on the dev window or any of the six earlier windows
 * tested, so this is race-window protection, not a dev optimisation. */
const MAX_SLIPPAGE_BPS = 150;

/** Closes seen so far, oldest first (one per scored bar, gaps add nothing). */
const closes: number[] = [];
/** Seq of the bar the entry buy filled on (-1 while flat). */
let entryFillSeq = -1;
/** Best position value over cost, in bps, since the entry fill. */
let peakBps = -1000000;
/** First seq a new entry may be decided on after an exit (-1: none). */
let coolUntilSeq = -1;
/** Whether the one scale-in top-up has been used for this position. */
let toppedUp = false;

/** The close-to-close return over `lookback` bars, in bps, or null too early. */
function returnBps(lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - lookback];
  return ((now - then) * 10000) / then;
}

/** The position's value over its cost, in integer bps (bigint, no floats). */
function positionBps(state: BarsState, qty: bigint, cost: bigint): number {
  const value = state.value(SYMBOL, qty);
  return Number((value * 10000n) / cost - 10000n);
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    closes.push(Number(bar.c));

    const lastSeq = state.warmupBars + TOTAL_BARS - 1;
    if (state.seq >= lastSeq || state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      const curBps = positionBps(state, held.qty, held.cost);
      if (curBps > peakBps) peakBps = curBps;
      const heldBars = state.seq - entryFillSeq;
      const exit = (): SellInput[] => {
        coolUntilSeq = state.seq + COOLDOWN_BARS;
        entryFillSeq = -1;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      };
      // One top-up on confirmation: the rest of the cash, once the move is real.
      if (!toppedUp && heldBars >= ADD_MIN_BARS && curBps >= ADD_BPS) {
        const cash = state.cash;
        if (cash >= BigInt(state.hello.fees.min_notional_quote_units)) {
          toppedUp = true;
          peakBps = curBps;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      if (curBps <= -STOP_BPS) return exit();
      if (peakBps >= TRAIL_ARM_BPS && peakBps - curBps >= TRAIL_BPS) return exit();
      return [];
    }

    // Flat: enter only on a fresh surge, after any cooldown, before the tail.
    const scoredSeq = state.seq - state.warmupBars;
    if (scoredSeq >= TOTAL_BARS - NO_BUY_TAIL_BARS) return [];
    if (state.seq < coolUntilSeq) return [];
    const surge = returnBps(ENTRY_LOOKBACK);
    if (surge === null || surge < ENTRY_BPS) return [];
    const notional = (state.cash * BigInt(ENTRY_SHARE_BPS)) / 10000n;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    entryFillSeq = state.seq + 1;
    peakBps = -1000000;
    toppedUp = false;
    const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
    return [order];
  },
});
