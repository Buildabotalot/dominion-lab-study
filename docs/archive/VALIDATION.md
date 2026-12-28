# Historical validation

The [selected aggregates](validation-evidence.json) preserve the earlier stress, comparison and replay checks. The November 13 stress run finished 196 of 200 games. Four games with random policies hit a limit. The scripted games all finished. The November 21 check replayed the 252 tournament games and 120 continuations.

The November 27 review reported agreement with [pinned Pyminion](../../research/pyminion-reference.json) across 29 scripted games and 1,276 turn boundaries. The comparator matched chance and normalized discard order. Of 30 separate effect cases, 29 final states matched. Workshop raised an exception in the reference when no affordable pile remained. Five attack cases differed at the reaction decision. See [the timing correction](../RULES_LEDGER.md).

To repeat the comparison with your own checkout of the pinned revision, run `npm run reference:check -- PATH_TO_PYMINION`. The comparator checks source hashes before loading the reference. These historical counts say nothing about browser coverage or independent sign-off on this release.
