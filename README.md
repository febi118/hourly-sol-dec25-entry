[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/febi118/hourly-sol-dec25-entry/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/febi118/hourly-sol-dec25-entry/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

# Hourly SOL Dec 25 — paper-trading bot

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) on make.fun (`solana-bars-1h`, long only, paper money).

## Strategy

Trend-filtered cross-sectional momentum with conservative sizing:

- Rebalance every 12 hourly bars. Rank symbols by a blend of 12h and 24h momentum (0.6 / 0.4).
- Buy only symbols whose fast EMA (6h) is above their slow EMA (18h) and whose 12h momentum exceeds +0.5% — a bar set from round-trip trading costs (~0.3%), not fitted to the dev window.
- Hold at most the top 4 qualifying symbols at 20% of equity each (below the 25% weight cap), so at least 20% always stays in cash.
- When nothing qualifies, hold two tiny 2% probe positions in the least-weak symbols, refreshed each rebalance, instead of sitting completely idle.
- Hourly exit check: sell a holding whose trend breaks (fast EMA below slow EMA) or whose 12h momentum drops under -2% (-4% exits immediately).

Deterministic: fixed parameters, stable tie-breaking, no randomness, no clock, no network. `vendor/makefun-bars.ts` is the unmodified kit SDK.

## Run

```sh
node main.ts
```

speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout.

## License

MIT — see [LICENSE](LICENSE).
