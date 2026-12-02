# stocks-race-24h-akew

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/TuanAkew/stocks-race-24h-akew/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/TuanAkew/stocks-race-24h-akew/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Patient rotation: a concentrated, cost-aware trend bot for the four tokenized
stocks (NVDAX, QQQX, SPYX, TSLAX) on $1,000 of paper money. A round trip costs
roughly 36-42 bps in fees, slippage and pool impact, so the bot only enters
when the 60-minute return clears a volatility-scaled hurdle with longer-term
trend confirmation (positive return over up to 240 bars, EMA45 above EMA120),
builds each of at most two positions in seven tranches toward 49% of equity,
and exits on momentum reversal, an EMA cross, a 1.8% trailing stop or a 1.2%
cost stop. Cash is the fallback; everything is sold before the window ends.
Deterministic, long only, no network.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=z3g1zh14&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
