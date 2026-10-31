# Operator question candidate — overlapping volBurst picks the weaker effective volatility

Source: Devin Review on at-ascon-agent PR #168 (upstream sync), finding BUG_..._0001 on `core/src/realtime/events.ts:747-748`. Upstream code — not patched in our fork; recorded here for the operator question list.

## What the code does

`StressSchedule.ouOverrideAt` picks, among overlapping `volBurst` events on one base, the event maximizing `magnitude * envelope(block)`:

```ts
if (vol === undefined || ev.magnitude * e > vol.peak * vol.envelope)
  vol = { peak: ev.magnitude, envelope: e };
```

The consumer then interpolates the walk's volatility as

```ts
params.volatility + (override.vol.peak - params.volatility) * override.vol.envelope
```

## Why the selection can be wrong

The effective post-interpolation volatility is `v + (m - v) * e = v(1-e) + m·e`. Ranking candidates by `m·e` ignores the `v(1-e)` term, which penalizes far-along envelopes (high `e`). With base vol `v`, burst A `m=0.10, e=0.5` and burst B `m=0.06, e=0.9` (overlapping on the same base):

- product rule picks B (`0.054 > 0.05`)
- effective vol: A gives `0.5v + 0.05`, B gives `0.1v + 0.054` — for `v = 0.02`, A yields 0.060 > B's 0.056.

So during overlaps the applied volatility can be the *weaker* of the two windows — opposite of the documented intent ("Overlapping bursts take the larger", line 376).

## Suggested direction

Select on the post-interpolation result, e.g. compare `v_base*(1-e) + m*e` per candidate (or apply each candidate to `params.volatility` and keep the max), which matches "take the larger" exactly. Low impact in practice: windows must overlap on one base and the products must be close.

## Question for the operator

Is ranking by `magnitude * envelope` intended (i.e. "the currently strongest instantaneous contribution"), or should the interpolation be applied per candidate before comparison?
