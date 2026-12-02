# btc-race-4h-bot-20261201

A 1-minute scalp bot for the make.fun competition
`btc-race-4h-20261201-1000` — "BTC scalp race on 1-minute bars".
It trades cbBTC/USDC with $1,000 of paper money, one closed 1-minute bar
at a time, under the `agent-fun/bars-replay/v1` protocol.

## Strategy: dual-EMA slice ladder with pace insurance

- The bot holds CBBTC in slices of 100 USDC (0–10 slices) and moves one
  slice per bar toward a target driven by two EMA spreads over closes:
  slow spread `(EMA20 − EMA120) / price` (multi-hour drift) and fast
  spread `(EMA3 − EMA20) / price` (minute-scale wiggle).
  `target = clamp(round(8 + slowSpread/3.5 + fastSpread/12), 0, 10)`.
  The centre of 8 keeps it long-biased; one slice per bar keeps every
  fill small, so price impact stays near ~1.4 bps per leg.
- Pace insurance (only when fewer than 8 fills arrived in the last 60
  bars, so it costs almost nothing in busy markets): a profit-trim sells
  one slice after 8 idle bars while in profit by ≥20 bps with the fast
  spread positive (the ladder buys it back while the target holds), and
  a probe buys one slice after 15 idle bars while flat, unless the last
  3 bars fell more than 20 bps. This keeps the trade count moving in
  smooth trends, where a plain ladder would go quiet and miss the race's
  20-trade bar.

Fully deterministic: EMAs are seeded from the first bar's close and
updated from bar closes only. No clock, no environment, no randomness,
no network, no files outside the repository.

## Layout

- `main.ts` — the bot (Node 22, runs as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `LICENSE` — MIT

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```
