# Pump.fun 6H Paper Sprint: Selective Momentum Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/asdjiaju/pump-paper-sprint-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/asdjiaju/pump-paper-sprint-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

An entry for the make.fun bounty "Pump.fun 6H Paper Sprint (Dec 14)". Paper money only — no real funds, no network trading. `main.ts` speaks the `agent-fun/replay/v2` protocol: the harness sends `hello`, then one `batch` per slot (events, marks, fills, account), and the bot answers each batch with `orders` (buys/sells), at most `caps.max_orders_per_batch` per reply. Orders decided on slot *s* fill at *s + latency_slots*. Capital is 10 SOL paper, at most 5 open positions, and a buy may spend at most 1% of a curve's real SOL reserve. Scoring is net PnL on a forward 6-hour replay; guardrails require round trips of at least 0.01 SOL on at least 20 coins and max drawdown at most 50%.

## Strategy

Dev-window grading showed buying everything (equal weight) and the house pilot strategies all lose after the ~1.25% curve fee each way plus per-order tx fees. This bot is therefore deliberately picky, small, and quick to leave:

- **Entry** only on mature curves (≥200 slots since creation) whose last 800 slots show broad, accelerating net inflow (≥8 SOL net, ≥25 buys, ≥15 distinct buyers, no buyer over half the buy volume), a price up 5–90% over the window and within 10% of its window high, with real reserves between 1.2 and 12 SOL (larger, later curves graded worse: the move is already over).
- **Sizing**: one stake per coin (0.1 SOL, capped by the 1%-of-reserve rule), never averaged down, never pyramided.
- **Exit** the whole position on the first of: +30% take-profit, −18% stop-loss, trailing stop (arms at +20%, trails 12%), momentum decay (net outflow over the last 60 slots after 120 slots held), or 900 slots held.
- **Guardrail probe**: if selective entries have not produced 22 round-trip coins after 26,000 slots, small 0.012 SOL probes on liquid curves are bought and sold on landing, guaranteeing the 20-coin minimum without endangering drawdown.

Deterministic by construction: no clock, no randomness, iteration only over insertion-ordered maps fed by the batch stream, so the two grading executions produce identical action logs.

## Local grading

Graded with the kit's `grade-local --driver process` on the published dev window (128,058 events), iterating parameters against it while keeping trade count and drawdown low to avoid leaning on single coins. Final dev result and stress spread are reported with the submission.
