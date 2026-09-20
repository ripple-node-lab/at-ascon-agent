---
name: testing-dashboard
description: How to run and end-to-end test the eris competition dashboard (vite app on :5173 reading runs/ artifacts) — server startup, view routes, and replay controls.
---

# Testing the eris competition dashboard

The dashboard is a read-only viz app over `runs/<id>/` artifacts. **No anvil, deployer, or chain is
needed** — it reads run files from disk.

## Start

```bash
source ~/.nvm/nvm.sh && nvm use 24
cd <repo root> && CI=true npm run dashboard   # vite dev server on http://localhost:5173
```

A vite plugin (`dashboard/vite.config.ts`) mounts the runs API at `/runs/*` on the same port:
`/runs/index.json` (newest-first, `kind:"matrix"` = competition dir), `/runs/mode.json`
(`audience`/`standings` switches via `ERIS_DASHBOARD_AUDIENCE` / `ERIS_DASHBOARD_STANDINGS` env),
`/runs/<id>/<artifact>`. Curl these to confirm which run/competition the UI will land on.

## Run-index caveats

- A dir is a *run* only if it has `summary.json`; a *competition* if it has `matrix.json`.
- A dir with neither is indexed only while `events.jsonl`/`blocks.csv` are <120s fresh (live);
  an aborted/incomplete run silently drops out of the index — check `/runs/index.json` if the
  "latest" landing isn't what you expected.
- Landing view = newest competition (matrix) unless localStorage `eris.competition` says
  otherwise; `eris.selectedRun` picks the scenario run. Clear localStorage for a clean first visit.

## Routes (client-side pathname routing)

- `/` — standings (HomePage): competition title, "N of M epochs scored", per-agent score table,
  "Scenarios" list (`regime#seed` rows; click a row → `/scenario` for that run)
- `/scenario` — per-block board replay: agent wallets | chain | venue state; bottom "Block axis"
- `/agent/<id>` — agent detail: tabs Standing / Overview / Rounds / Positions / Trade history /
  Decision log (log tab only when mode.audience=false)
- `/markets`, `/explorer` — venue panels and block/tx list for the selected run

## Replay controls gotcha

The block-axis transport buttons (|◀ ◀ ▶play ▶ ▶|) have small hit targets — verify clicks landed
by watching the "Block N · i / n" counter. Reliable alternative built into the app: **keyboard
←/→ step and space play/pause** work globally once the page has focus (hint text: "← → step ·
space plays"). Clicking a standings row on `/` navigates to `/agent/<id>`; clicking the small ☆
pins instead — hit the row's name/score cells, not the star.

## What to assert per view

- `/`: H1 = competition's scenarioSet name (e.g. "trend-check"), status "N of M epochs scored",
  all roster ids in the standings rows, scenario rows named `regime#seed`.
- `/scenario`: header `seed N · R rounds × B blocks`, wallet nodes for every roster agent, venue
  panels (Uniswap/Balancer/Curve price, GMX OI, Aave utilisation, LST discount, eUSD), "This
  block" tx count, per-round standings staying "not scored yet" until the replay head passes the
  round boundary (the no-future-leakage gate).
- `/agent/<id>`: stat cards, "by epoch" + "by regime" tables, ~N trades in Trade history,
  Decision log lines parsed from `agents/<id>.jsonl` (action types + reason strings).
