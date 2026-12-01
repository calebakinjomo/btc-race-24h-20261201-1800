# PulseSurge — BTC trading bot for make.fun `btc-race-24h-20261201-1800`

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/calebakinjomo/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/calebakinjomo/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

A surge-riding bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on
1-minute bars, built for the make.fun 24-hour BTC trading-bot race. See the
bounty at https://make.fun/bounty/btc-race-24h-20261201-1800.

## Strategy

BTC's money on 1-minute bars is in the rare multi-hour surges, not in
minute-to-minute chop, so PulseSurge waits for a sharp 20-minute surge to
declare itself, buys most of the cash, adds the rest once the move confirms,
then lets the winner run behind a wide trailing stop:

- **Entry:** the 20-bar close-to-close return reaches +60 bps. Buys 80% of cash.
- **Scale-in:** once, at least 3 bars after the entry fill, when the position
  is +30 bps over its cost — spends the remaining cash, so a confirmed surge
  ends up fully invested while a false start only ever risks 80%.
- **Exits:** hard stop at −50 bps under cost; trailing stop 100 bps under the
  best position value since entry, armed once that best value is +100 bps
  over cost. All exits sell the whole position.
- **Cooldown:** 150 bars with no new entries after any full exit, so the bot
  never chases the same move straight back.
- **Endgame:** no new buys in the last 180 bars of the window — a late entry
  would mostly pay the round-trip cost and then be flattened at the final
  close. The bot's winners hold 240–996 bars, so a surge starting inside the
  last 3 hours has no time to play out; the late entries in the earlier
  windows only ever stopped out or scratched.
- One position only, long only, no leverage. Every order caps its slippage at
  150 bps past the close it was decided on.

All money maths is integer micro-USDC (bigint). The entry return is a float
ratio of two integer closes — deterministic IEEE 754, so the same bars give
the same orders run after run. No clock, no environment, no randomness, no
network.

## How it was calibrated

The dev window (1,440 bars, 2026-11-30 18:00 UTC → 2026-12-01 18:00 UTC) rose
+2.66% overall but fell first, then surged through the middle of the window
and faded late. A harness-exact offline backtester (fill model copied from
the kit's engine source, verified to reproduce `grade-local` exactly on the
buy-and-hold baseline) swept thousands of parameter combinations. The
findings that shaped this bot:

- Tight stops and fast scalping lose: 1-minute noise is ~7 bps, so stops
  under ~100 bps get chopped and every round trip costs ~30 bps.
- Wide stops win: a 100 bps trailing stop lets multi-hour trends run, and a
  −50 bps hard stop caps the damage when a surge fails.
- Reversal exits, EMA exits, take-profits and partial take-profits all
  tested worse — they cut good trades short or whipsaw in chop.
- The chosen settings sit on a wide plateau, not a knife's edge: neighbours
  score within a few dollars on dev, and the bot stays positive on average
  across six earlier 24-hour windows (mean +$8.17, worst −$12.07), with max
  drawdown under 2.6% on every window tested.

## Dev-window performance

Graded locally with the kit harness (`grade-local --driver process`) on the
frozen 24h dev window, run twice with identical action logs:

| Metric | Value |
| --- | --- |
| Net PnL | **+$38.265467** |
| Trades | 3 |
| Max drawdown | 1.145% (limit 25%) |
| Fees | $0.815473 |
| Rejected orders | 0 |
| Win rate | 1.0 |
| Net PnL at 2x fees | +$37.436046 |
| action_log_sha256 | `250f46016ca96917ef2f78c1d175c6b1e6331d5232326a0320bbcec7800e6b6b` |

For comparison, buy-and-hold on the same window scores +$25.26.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — the kit's protocol shim (vendored from the kit)
- `LICENSE` — MIT
