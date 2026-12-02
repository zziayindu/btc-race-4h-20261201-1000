[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/zziayindu/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/zziayindu/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC scalp race bot — btc-race-4h-20261201-1000

A trading bot for the [make.fun BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000) ($100 prize pool, 50 paid places). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper money — nothing is traded for real.

## Official dev grade (grade-local, process driver)

- **Net PnL +$5.478381** (return +0.55%) — dev gate passed (above $0)
- **285 trades**, max drawdown **2.66%**, 1 rejected order (the last bar's
  `after_end`, unavoidable: the protocol gives the bot no way to know a bar
  is the last), guardrails met, two executions byte-for-byte identical
- Per 4-hour block of the dev window: 42 / 85 / 38 / 37 / 41 / 42 trades —
  every block clears the 20-trade race bar with margin; block PnLs
  -$2.66 / -$2.37 / -$2.12 / +$3.97 / +$5.63 / +$3.32
- Exact integer simulator reproduces the official grade to the last
  micro-USDC (+$5.4784, 285 trades, 2.66% drawdown)

## Strategy

An asymmetric ladder in $100 slices, long only, re-anchored every 240 bars:

- The bot holds up to 10 slices of $100. Its target slice count depends on
  where the price sits versus an anchor (the first close, re-anchored every
  240 bars so each 4-hour stretch starts from its own level): centre 6
  slices at the anchor, one more per 12 bps below it, one fewer per 30 bps
  above it. Buying dips faster than selling rips keeps it invested through
  rallies while still banking slices near the top; the 240-bar re-anchor
  keeps the ladder engaged when the price drifts far from the day's open,
  which is what strands a fixed-anchor ladder at 0 or 10 slices.
- Small slices keep each fill's own price impact near 1.4 bps, so a round
  trip costs about 13 bps instead of about 26 bps full-size — which matters,
  because on the dev window 1-minute trend-following loses to whipsaw plus
  the 1-bar fill latency, and buy-and-hold trades only once and fails the
  20-trade guardrail.
- When the ladder saturates (target 0 or 10 slices) and no fill has landed
  for 12 bars, the bot opens a 1-slice scalp in the direction the saturation
  points (buy when empty, sell one slice when full) and exits it at +20 bps
  or after 8 bars, whichever comes first. The scalp slice is kept out of the
  ladder's own slice count, so the ladder never fights it, and a scalp exit
  that cannot be placed (no cash for the buy-back, nothing left to sell) is
  abandoned instead of jamming the bot — that jam froze an earlier
  prototype's rotation leg outright, and the fix was verified in the
  simulator before it shipped.
- At most 1 order per bar; every order caps slippage at 100 bps from the
  latest close (the largest 1-minute move on the dev window is 52 bps).

## Layout

- `main.ts` — the bot (Node 22, standard library only, via the kit SDK shim)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts`
- `.makefun/owner.json` — claim file for wallet
  `gwSmMfs89nKQFusujWHN8Qd65yvMoS3MnbPvkQD9Lap`

## Reproduce

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## License

MIT — see `LICENSE`.
