# Pump.fun 6H Paper Bot — Momentum Breakout + Dip Mean-Reversion

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/chanjume/pump-fun-6h-bot-1208-repo/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/chanjume/pump-fun-6h-bot-1208-repo/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Paper trading only: no network, no secrets, no real money. A deterministic bot
for the `pumpfun-replay/v2` harness (`pumpfun-forward-6h`, ranked by `net_pnl`).

## Strategy

Two entry arms, both small-first with hard exits:

- **Momentum breakout (40 slots):** a curve past its first minute of life,
  holding 1–80 SOL of real reserve, up 8–120% over 40 slots on real buy flow
  (net ≥ 0.5 SOL, ≥ 4 buys from ≥ 4 distinct wallets), within 3% of its window
  high, with inflow accelerating (newer half beats older half). First buy
  0.05 SOL, pyramid 0.15 SOL at a time into strength only, up to 0.60 SOL.
  The creator must not have sold.
- **Dip mean-reversion:** a curve 18–45% below its 250-slot high, holding
  ≥ 3 SOL, whose last 6 trades are at least half buys with the most recent
  trade a buy. Tranches of 0.10 SOL up to 0.30 SOL.

**Exits** (whole position, first trigger wins): stop-loss −18% / −12%,
take-profit +60% / +18%, trailing stop −25% from the peak once +8% up, max
hold 1500 / 500 slots, fade-out on net flow < −1 SOL over 15 slots, any
single sell ≥ 2 SOL, or a creator sell.

**Guardrails:** at most 5 open positions, at most 5 SOL of cost in total,
never more than 0.60 SOL in one coin, 2–3 entries max per coin, 150-slot
cooldown after an exit. A pacing guardrail opens tiny 0.02 SOL probe round
trips when fills/coins lag a straight-line pace toward 30 coins / 90 fills
over 6 hours of block time, so the run clears the 20-coin round-trip minimum
even on a quiet window.

## Layout

- `main.ts` — the whole strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored
  byte-identical; it owns the replay protocol wire.

## License

MIT — see `LICENSE`.
