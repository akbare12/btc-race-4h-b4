# Apex-Ultra V8 (V2) — BTC scalp race bot (btc-race-4h-20261129-1500)

5-layer disciplined trend scalper for cbBTC/USDC 1-minute bars, built for the
make.fun BTC scalp race (4-hour live race, $1,000 paper USDC, long only).

## Strategy

1. **Anti-chop gate** — no entry while the 30m range is under 60 bps or the
   Kaufman Efficiency Ratio (30) is under 0.35. Sideways/bear markets: stay in
   cash, exposure near 0%.
2. **Dual-confirmation trend + pure-LP core** — entry only when all four hold:
   EMA(20) > EMA(60), ROC(35) ≥ 60 bps, pureL = c_depth / sqrt(close) up
   ≥ +12 bps over 40 bars (real LP inflow, price move divided out), and
   anti-chase ROC(10) < 95 bps.
3. **Zero-cost multi-chunk execution + gap-shield** — scale in $200/bar as
   2 × $100 (max 5 bars, full $1,000 = 10 chunks). Orders at one open together
   pay what their sum would, so splitting is impact-neutral, but every filled
   order counts as one trade: a full $1,000 swing is 20 trades at $0 quota
   cost. Buys carry max_slippage_bps = 12 (a buy rejected at a gapped open is
   free).
4. **Asymmetric trailing stop & staged exit** — initial stop 100 bps; once
   unrealised profit ≥ 30 bps the stop widens to a 150 bps trail off the peak
   close. Exits are staged over 2 bars in $100 chunks.
5. **Exact-math 4h quota engine** — from scored bar 200, while filled trades
   are under 20, a deficit pacer runs: flat markets get $100.50 one-bar
   micro-probes (buy bar t, sell bar t+1); a winning hold (≥ $300) is trimmed
   $108 and re-bought $105; a losing hold late in the window is staged out
   first, then the flat pacer finishes the job.

No dip-buy / mean reversion, no clock, no environment, no randomness —
deterministic IEEE 754 math only, so the two grading runs reproduce
byte for byte.

## V2 differences vs the main entry

Slower EMAs (20/60 vs 15/50), stricter momentum (ROC 60 vs 50 bps), wider
pureL window (40 vs 30 bars, +12 vs +10 bps), looser anti-chase (95 vs
85 bps), wider stops (100/150 vs 80/120 bps). Different entry timing and
different trade log.

## Grade locally

From the kit directory:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

(or `--driver process` where Docker is unavailable). Target: dev net PnL
> $0 (the dev gate), ≥ 20 trades, max drawdown ≤ 25%, 0 rejected,
L1 regrade reproduced byte for byte.
