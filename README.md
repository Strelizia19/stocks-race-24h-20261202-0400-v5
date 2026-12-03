# stocks-race-24h-20261202-0400-v5 — "Two-Engine Swing Rider"

A bot for the make.fun stocks race (NVDAX / QQQX / SPYX / TSLAX vs USDC,
$1,000 paper, long only, 1-minute bars). Node 22 entrypoint: `main.ts`
(run as `node /bot/main.ts`); the protocol shim is vendored unchanged
from the kit at `vendor/makefun-bars.ts`.

## Idea

The dev window splits the universe in two. NVDAX moves ~9.4 bps per
1-minute bar and TSLAX ~5.0 bps; QQQX (~2.1 bps) and SPYX (~1.4 bps)
barely move further in an hour than one round trip costs (~42 bps in
fees, slippage and impact). So this bot does not trade QQQX or SPYX.

Two engines share one position per symbol:

1. **Trend ride** — enter only on a genuine multi-hour push: the 60-bar
   log return crossing above 100 bps (NVDAX) / 80 bps (TSLAX) while the
   close sits above its 60-bar average. One full-size entry (50% of
   equity), then the position is worked: ladder sells of a quarter at
   +100 / +160 / +220 / +280 bps over average cost, pyramid refills of
   10% of equity (up to four) while the 60-bar return stays above
   120 bps, a trailing stop 110 bps under the highest close since
   entry, a hard stop at −150 bps, a 400-bar maximum hold.
2. **Range swing (NVDAX only)** — when the long trend is flat (240-bar
   return above −50 bps) but the 120-bar range is wide (≥ 150 bps),
   buy within 20 bps of the 120-bar low and sell back toward the top:
   a third at +60 bps, a third at +100 bps, the rest at +130 bps,
   −100 bps, or within 30 bps of the 120-bar high.

## Why these numbers

Every threshold comes from the dev window's own statistics (per-bar
volatility, 60/120/240-bar return distributions) and a from-scratch
Python replay that mimics the harness fill model (next-bar open,
10 bps fee, 5 bps slippage, constant-product impact against the bar's
open depth). Pure dip-buying, short-horizon momentum scalps, EMA
crosses, Donchian breakouts and cross-sectional rotation were all
tested in that replay and lost money on this window; the two engines
above were the combination that made money.

## Local dev grade

Simulated replay (Python, same fill model): **+$14.99, 20 trades,
max drawdown 0.74%**. Official local grade (`grade-local`, process
driver — Docker daemon unavailable on this machine):
**net PnL +14.989075 USDC, 20 trades, win rate 0.80, max drawdown
0.007429, fees 5.108863 USDC, net PnL at 2x fees +9.888809 USDC,
guardrails met, 0 rejected orders, L1 regrade reproduced byte for
byte**. Per symbol: NVDAX +12.274139 USDC (17 trades), TSLAX
+2.714936 USDC (3 trades), QQQX/SPYX untraded. Full grade output in
the coordinator's grade folder (result_sha256
65da277cab0391264514a402c74e27adc9e2891de7c2dddbb5018dd2ace0de05).

Run the official local grade with the kit's CLI:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

## Determinism

The bot is a pure function of the bars it has been sent: no clock,
no environment, no randomness. Two runs produce identical orders.
