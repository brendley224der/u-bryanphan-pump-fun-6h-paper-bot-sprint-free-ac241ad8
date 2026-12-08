# u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/brendley224der/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/brendley224der/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`). It trades 10 SOL of paper money on a live 6h pump.fun replay. Free to enter; top 3 net PnL share $2.00 USDC.

## Strategy: launch sniper

What the dev window's own data says (measured on the kit dataset, 1222 coins):

- Run-ups happen FAST: coins that ever rise 20% reach their peak a median of 17 slots after creation. Entries must be early and exits faster.
- Dip-buying is a losing game: of 479 dips of 30%+ off the running high, only 77 ever recover to within 10% of that high. This bot never buys a dip.
- Completions pay: the 35 coins that complete run up a median of 13.7x from creation. A position whose curve approaches the ~85 SOL completion zone is ridden, not sold.
- 59% of coins run up 10%+ at some point, so a tight take-profit on a well-filtered early entry can win often — if the entry filter keeps out bundled launches and dead-on-arrival coins.

The bot buys a coin 1–8 slots after its creation, only when its opening tape looks organic: at least 4 distinct non-creator buyers, positive net SOL inflow, the creator has not sold, the creator's own buy is small (≤ 2.5 SOL), and the price has run up at most 25% from creation (never chase a spike that already happened). Buys are capped at 1% of the curve's real SOL per reply, so size scales in as the curve grows — up to 0.3 SOL per coin while the price keeps rising on positive flow.

Exits are tight: +12% take-profit, −8% stop loss, a 6% trailing stop once ahead, a 25-slot max hold, immediate exit when the creator sells or a whale dumps, and a completion ride that disables the take-profit once real SOL nears 70.

Local backtest on the kit's dev window (offline port of the replay engine): **+0.028 SOL net PnL, 188 fills, 78 coins, max drawdown 0.6%** — positive across all four failed-tx draws (mean +0.029, worst +0.026). Cut during development after backtesting: a "survivor" mode buying coins that already ran up (−1.3 SOL), a "migration ride" buying the first crossing of 40 SOL (−2.0 SOL), and a late-organic tier (−0.12 SOL).

## Run it

```sh
node main.ts
```

Runs on Node 22.18+ with no dependencies: `main.ts` hands the strategy in `strategy.ts` to the vendored SDK shim in `vendor/agentfun-bot.ts` (a byte-for-byte copy of the kit's `sdk/ts/agentfun-bot.ts`), which speaks `agent-fun/replay/v2` on stdin/stdout. The bot is deterministic — no clock, no randomness, no I/O — so the grader's two executions produce byte-identical action logs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=amsc6jjj&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
