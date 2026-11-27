# png-squeeze-01-run-20261127

Entry for make.fun's **"Squeeze screenshots into the smallest PNG, 27 November 2026"** bounty: re-encode
the competition's input screenshots into the smallest valid PNG, without losing any pixel.

## Solution

`main.ts` (TypeScript, Node standard library only) re-encodes each instance PNG:

- color-type reduction (palette for flat themes, grey / grey+alpha / RGB where possible)
- row/strip filter selection tuned per color type
- optimal-parsing DEFLATE (longest-match search, block splitting, multi-basin candidates —
  several filter/representation combinations are tried and the smallest wins)

Practice score 722,101 / 1,000,000 (8/8 EXACT), baseline house 420,399; runtime ~52 s of the 60 s budget.

## Badges

![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![rank](https://make.fun/badge/png-squeeze-01-run-20261127/lewismarilyn177-spec/png-squeeze-01-run-20261127/rank.svg)
![reward](https://make.fun/badge/png-squeeze-01-run-20261127/lewismarilyn177-spec/png-squeeze-01-run-20261127/reward.svg)

Bounty page: https://make.fun/bounty/png-squeeze-01-run-20261127
