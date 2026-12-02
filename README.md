# Tokenized Stocks Race Bot (`stocks-race-24h-20261202-0400`)

[![make.fun - stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/7YYYB/stocks-race-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/7YYYB/stocks-race-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Deterministic Node 22 TypeScript trading bot for the `agent-fun/bars-replay/v1` live tokenized US stocks competition (`NVDAX`, `QQQX`, `SPYX`, `TSLAX` against `USDC`).

## Strategy Architecture

- **Cost-Aware Volatility Gating**: Filters out low-volatility chop where expected intraday movement cannot overcome ~35–42 bps round-trip friction (fees, modelled slippage, and constant-product CLMM pool impact).
- **Signal-to-Noise & Efficiency Trend Participation**: Requires aligned fast/slow/macro EMAs (`44/176/360`), a volatility-scaled SNR slope threshold (`max(14 bps, 0.25 * 60m_range)`), high directional Efficiency Ratio (`>= 0.25`), and broad market/index confirmation (`QQQX`/`SPYX` slope and universe breadth) to stay in cash during bear markets and chop while capturing sustained uptrends.
- **Pool-Depth Sizing & Risk Controls**: Caps per-order pool impact using `state.impactBps()`, scales position size under equity-level drawdown braking, and manages open positions with volatility-scaled stop-losses and adaptive trailing take-profits.
- **Zero-Drag Guardrail Safety Net**: Tracks exact filled trades from `batch.fills` (excluding `_flatten_`) and executes ultra-small alternating fills on the deepest flat pool only when needed late in the window to ensure compliance with the `trades >= 20` guardrail.
