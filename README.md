# u-luna-dev-hourly-sol-usdc-paper-94dfa8ca

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/jakivvv12-ui/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/jakivvv12-ui/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Deterministic hourly paper-trading bot for the `solana-bars-1h` replay: regime-scaled cross-sectional momentum over the 7-symbol universe. It opens with an equal-weight starter slice, then rebalances every 12 bars toward softmax-tilted momentum targets (6/12/24-bar scores, inverse-volatility sizing). Total exposure follows the equal-weight index regime with fast crash/rip overrides; down-regime eligibility is strict and concentrated, and a confirmed crash with nothing eligible goes to cash. Per-position hard and trailing stops are checked every bar, a portfolio drawdown guard halves exposure past 7% drawdown and flattens past 13%, and a pacing guard keeps the filled-trade count above the guardrail minimum. Paper money only; no network, no clock, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (hello, batches, replies). Grade it locally with the kit's `grade-local` command.

---

<sub>Entered on [make.fun](https://make.fun/?ref=0vka1qv8&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
