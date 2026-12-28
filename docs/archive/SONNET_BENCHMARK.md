# Sonnet proposal and November 27 evidence review

These observations were recorded by 2026-11-27. The underlying game logs aren't included. The Muse results below came from different experiments.

## What prompted the design

- A matched Muse series stopped with 63 of 100 attempts recorded. The revised protocol counted 28 forfeits with retained memory and 13 with fresh memory. A formatting failure provides little information about buying skill. Dropping those failures changes which games count.
- In ten live Muse self-play games, opening Gardens buys with four coins went from zero of seven opportunities in the first five games to eight of nine in the last five. Neither player bought a Province. No in-play file lookup returned text. Earlier games appeared in context summaries.
- On Clean Engine against Big Smithy, retained memory earned one win and one draw. Fresh memory earned one win. The entire +0.10 match-point difference came from one draw on five paired deals.

## What we rehearsed

We proposed 50 games between two Sonnet seats on distinct kingdoms. Each player would keep its own files and conversation. Five unseen kingdoms, two starting orders and three memory assignments would give 30 tests. Each experienced player would face a fresh opponent. The shared control would start both players fresh.

A scripted rehearsal completed all 50 games and 30 probes. The policy ignored memory and the three assignments yielded identical boards within each test block. A simulated HTTP test exercised two player sessions. No live Sonnet games had run at the time of this review. No later Sonnet outcomes are included.

To generate a local scripted example, run `node app/scripts/sonnet-series.js --rehearse --through=1`, then `npm run traces:snapshot`. Open the file printed by the second command. The viewer reads rehearsal journals by default. Set `DOMINION_TRACE_DIR` to another compatible directory of game journals if needed.
