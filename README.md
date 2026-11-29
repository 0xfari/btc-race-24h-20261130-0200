# btc-race-24h-20261130-0200

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/0xfari/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/0xfari/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A trading bot for make.fun's 24-hour BTC race: it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with $1,000 of paper money. A volatility-gated trend core (EMA 13/34/120, signals only acted on while 60-bar realised volatility is at least 5 bps) buys the whole account on a confirmed up-cross and sells everything on a down-cross or a close under the 120-bar EMA, holding through dead air instead of trading the chop. A $100 fallback trade fires late in the window if nothing has filled yet, so the entry always clears the one-trade guardrail. Backtested on the dev window: net PnL +$23.21, 2 trades, max drawdown 0.84%. Every baseline loses money on the same window (buy-and-hold -$2.77, EMA-cross -$86.30).

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout: it reads a hello line, one batch per minute, then done, and answers every batch with exactly one reply. Only the standard library and the vendored SDK shim in `vendor/` are used; no network, no clock, no randomness, so the same bars always give the same orders.

## License

MIT — see LICENSE.
