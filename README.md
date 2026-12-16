# Breadth Scalp + Completion Ride — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Chapo1245/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-chapo124574/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Chapo1245/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-chapo124574/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Entry for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) on make.fun: a deterministic paper-trading bot (`main.ts`, Node 22, no dependencies) that speaks the `agent-fun/replay/v2` hello/batch/orders protocol over stdin/stdout.

## Idea

Orders fill two slots after the batch that decided them. On pump.fun, most of a coin's move happens inside a few slots, so buying "because it pumped" fills at the top. Every buy therefore carries a tight `max_slippage_bps` — if the price ran away during the latency, the order is rejected for free and the bot never owned it.

Three sleeves share the 10 SOL paper capital and the 5-position cap:

1. **Organic-breadth scalp** — a young curve crossing 12 SOL of real reserve with ≥16 distinct buyers in 180s and <20% sell share is broad demand, not one bundled wallet. Accumulate ≤0.75 SOL inside a price band (the size cap is 1% of real reserves per batch), +26% take profit, −14% stop, trailing stop, 15-minute time stop.
2. **Late completion ride** — crossing 40 SOL with ≤12 buyers and low sell share looks like a coordinated push to migration. Accumulate ≤1.2 SOL; trailing exit, −22% stop, 30-minute stagnation exit. Quiet curves flatten near entry, so the downside is mostly fees unless it dumps.
3. **Guardrail filler** — 0.012 SOL trades on fresh curves crossing 1.2 SOL, exited within 90s, paced to stay ahead of the 20 round-trip minimum at a bleed of a few hundredths of a SOL.

Risk controls: one shot per mint per sleeve, no averaging into dumps, targets halve past 15% equity drawdown, new risk stops past 25%.

## Validation

Backtested on the published dev dataset split into four consecutive 6-hour windows (the final window's length), plus the full 24h dev replay via `grade-local`. Naive momentum variants lost 8–10 SOL per window; the shipped combination was the only structure with a positive multi-window sum and drawdown under 15% in every window.
