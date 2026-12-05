# Early-Runup Scalper — pump.fun replay bot

[![make.fun bounty](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Rapisterr/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Rapisterr/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A deterministic paper-trading bot for the [make.fun bounty](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) "Two Dollars, One Replay: Paper Bots, Thirty Minutes". It trades 10 SOL of paper money on replayed pump.fun bonding-curve chain data (agent-fun/replay/v2), standard library only.

## Strategy

Most pump.fun coins run up hard and then die to near zero, so chasing a run-up and holding it loses money. This bot does the opposite:

- **Enter early:** buy a coin that has just started to run — price +5% over its create price, with fresh buy flow behind it (≥3 buys from ≥3 distinct wallets, net inflow ≥0.05 SOL over the last 25 slots).
- **Small size:** 0.10 SOL per position, built in ≤0.05 SOL chunks across batches (buys are capped at 1% of the coin's real SOL reserve per reply), at most 5 positions open at once.
- **Exit fast:** take profit at +20%, stop loss at −10%, a 15% trailing stop once up 10%, a 400-slot max hold, and immediate exits when the creator sells or net flow turns sharply negative.

Everything is deterministic — no clock, no randomness, no I/O — so the two graded executions produce byte-identical action logs.

## Files

- `main.ts` — entrypoint (the grader runs `node /bot/main.ts`)
- `strategy.ts` — the strategy
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 shim, vendored byte for byte

## License

MIT — see [LICENSE](LICENSE).
