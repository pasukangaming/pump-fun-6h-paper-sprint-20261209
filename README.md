# Pump.fun 6H Paper Sprint — Dip-and-Ride Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/pasukangaming/pump-fun-6h-paper-sprint-20261209/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/pasukangaming/pump-fun-6h-paper-sprint-20261209/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve events, ranked by net PnL after fees.

## Strategy: dip-and-ride

Most fresh pump.fun curves bleed out, so the bot only pays for three narrow situations and leaves quickly in all of them — all in `strategy.ts`, written from scratch for this entry. The shipped tune was picked by grading every variant on the kit's frozen dev window (see "Local grading results" below); the runner and snap-back entries are disabled in the default tune because every variant of them lost money on dev, and the code is kept so they can be re-enabled with a threshold change.

- **Green shoot** (the only live entry) — a very young curve (3–180 slots old) whose launch looks honest: the creator bought in first with a modest amount and has not sold, at least 8 distinct wallets are buying, buys are at least 80% of trades, real SOL sits between 0.5 and 8, and the price has not already run more than 40% off its first trade. One small 0.02 SOL ticket, never added to, exited at once if the creator sells.
- **Runner** (disabled in the shipped tune) — a mature curve (60+ slots) with buy flow still accelerating over a 40-slot window: net SOL inflow, several buys from several distinct wallets, price up and hugging its window high, with more inflow in the newer half of the window than the older half. Starts at 0.03 SOL and only adds (0.08 SOL at a time, up to 0.30 SOL) while the price is at or above the last buy and inflow stays positive.
- **Snap-back** (disabled in the shipped tune) — a curve that fell 20–50% off its high over the last 1200 slots while buyers step back in (the last trade is a buy and at least 4 of the last 6 trades are buys) with at least 2 SOL of real reserves behind it. One 0.03 SOL ticket, no chasing.
- **Exits** — first of: +20% take profit, an 6% trailing stop once armed at +8%, a −6% hard stop, buy flow fading (net SOL under −0.5 over 30 slots), or an 800-slot time limit unless the position is up 6%. Creator selling kills a green-shoot position immediately. After any exit the same curve cools off for 900 slots, and no curve is entered more than twice per run.
- **Guardrail probes** — if our own fills or distinct coins lag the pace the run needs (21 coins, 60 fills, about one new coin per 2000 slots and one fill per 900 slots), one tiny 0.01 SOL round trip at a time on the most liquid unseen curve keeps the entry above the 20-coin / 0.01 SOL round-trip minimums. Probes are serialised (never more than one open) and prefer curves the run has never bought, so they stay a guardrail device instead of becoming the strategy.

Every buy respects the 1%-of-real-reserve size cap, the 5-open-position cap, and the 16-orders-per-batch cap.

## Determinism

No clock, no randomness, no network, no environment reads. Every decision is a pure function of the batches the harness sends, iterated over insertion-ordered maps, so the two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint: hands the strategy to the SDK shim.
- `strategy.ts` — the whole strategy (entries, sizing, exits, probes).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte.
- `LICENSE` — MIT.

## How to run it (local grading)

From the kit directory (the kit is not part of this repository):

```sh
node --import <keep-dispatcher> cli/makefun.mjs grade-local --kit <kit> --bot <repo> --driver process
```

## Local grading results

Graded with the kit's own `grade-local` (process driver) on the frozen dev window, plus the kit pilots for comparison. Every variant below lost money on dev — the final 6h window is different data, so the pick is the least-bad variant that passes all guardrails with the widest margin.

| Entry | Net PnL (SOL) | Fills | Coins | Round trips | Max drawdown |
|---|---|---|---|---|---|
| **This bot (shipped tune)** | **−0.0123** | 128 | 64 | 64 | 0.26% |
| This bot, loose shoot filter (6 buyers / 70% buys) | −0.0387 | 24 | 5 | 10 | 0.99% (guardrail FAIL: 5 coins) |
| This bot, full hybrid (runner + snap-back on) | −1.074 | 924 | 302 | 361 | 11.5% |
| Kit pilot: sniper | −0.490 | 845 | 353 | 353 | 5.34% |
| Kit pilot: reversion | −3.949 | 2332 | 197 | 425 | 48.8% |
| Kit pilot: momentum | −9.610 | 441 | 52 | 86 | 96.4% (guardrail FAIL) |

Shipped tune, official grade: net PnL −0.01226 SOL (return −0.12%, 90% interval −0.063 .. +0.052 SOL), 128 fills over 64 coins, 64 round trips, win rate 17.2%, max drawdown 0.26%, guardrails met. Determinism: the two graded executions reproduced the action log byte for byte (action-log sha256 `be689571adc71e39c098874e8ae5e9dcf94519ae014cf2a2453e29cd230a087b`).

Honest note: dev net PnL is negative (−0.012 SOL). A prize needs net PnL above 0 SOL on the final 6h window, which is different data — no variant tested was positive on dev. This entry is shippable (guardrails pass with wide margin, drawdown 0.26% vs the 50% cap) but the final outcome is uncertain.

## License

MIT — see [LICENSE](LICENSE).
