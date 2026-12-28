# What we tried

Last updated 2026-12-28

The clearest result came from supplying a buying guide. The same model learned much less when it had to write its own notes. Dates below refer to the experiment or the review that recorded it. Some older results survive only in written summaries. The [archive index](archive/README.md) lists them.

## November 6–11, 2026. Building the game

The [November 6 review](archive/DOMRAY_AUDIT.md) found that [domray probes](../research/domray-probes.json) exposed hidden cards and accepted invalid selections. We built a smaller engine. On November 10 we corrected a second problem. Witch drew cards and Militia received coins before the defender could react. [Engine 0.2.0](RULES_LEDGER.md) pauses first.

On November 11 we fixed replays that displayed multi-card choices in menu order and restarts that ignored changed settings. A [ten-game mock run](archive/EXECUTION_PLAN.md) produced four equal pairs with unchanged parent memory. We also fixed a [race between journal writers](archive/JOURNAL_RECOVERY.md).

## November 12–13. The first model games

Astra beat Sol 6–4 in the [native pilot](archive/PILOT.md). The last three games changed kingdoms mid-study. In games one and two, the order of keys in final counts revealed some deck order. We fixed the relay during game three and later the engine. The players also saw different amounts of repeated context. We withdrew the [five-pair live test](archive/NOTEBOOK_PILOT_PROTOCOL.md) of an imported notebook.

A [lost-response test](archive/IMPLEMENTATION_REVIEW.md) showed that retrying a history request could hide events. We don't know of a lost reply in the pilot. The November 13 [stress report](archive/validation-evidence.json) shows 196 completions in 200 games. Four games with random policies hit the cap. We kept those games separate from wins and draws.

## November 21. Checking scripted opponents

The tournament in [scripted-baselines.csv](../results/scripted-baselines.csv) finished 252 games. Double Witch earned 0.833 match points on Witching hour and 0.389 on First principles, where Witch wasn't available. We fixed a replay problem and verified [120 continuations](archive/validation-evidence.json) again. A [model baseline](archive/BASELINE_RESULTS_2026_11_21.md) failed to start before inference.

The [implementation review](archive/IMPLEMENTATION_REVIEW.md) found that an unrelated game journal could pass restart checks and simulated calls could appear live. We also tightened winner checks and memory accounting. A separate [notebook control](../results/scripted-notebook-control.csv) gave identical outcomes on all six deals with a policy that ignored notes.

## By November 27. Tool use got in the way

The first Muse attempt forfeited during compaction. After we changed the summary request, Muse lost 28–33 and then won three of five training games. Its first probe finished the board but requested two reads at once during reflection. We paused with zero completed evaluation pairs. See the [attempt ledger](../results/muse-live-pilot.csv) and [pilot account](archive/OPENROUTER_PILOT.md). The [scripted control](../results/muse-scripted-scale-control.csv) matched on all 18 deals across 36 games.

The [November 27 review](archive/SONNET_BENCHMARK.md) describes several other runs. The matched series stopped after 63 of 100 attempts. The revised protocol recorded 28 forfeits with retained memory and 13 with fresh memory. In another comparison, one extra draw on five paired deals explained the entire +0.10 difference. Retained context and notebook access were mixed. The proposed Sonnet comparison completed 50 practice games and 30 probes with scripts only. The review reports zero live Sonnet games at that point.

The [engine comparison](archive/VALIDATION.md) matched 1,276 turn boundaries in 29 games. It also records a Workshop exception and five reaction-timing disagreements. We kept the local timing rule.

## November 28–30. Isolating the notebook

We limited the model to purchases and gains. The first live check stopped on a provider response error. The [next check](../results/notes-study-smoke.json) used 700 completion tokens without writing a word. The [reply probe](../results/reply-probe.jsonl) led us to low reasoning effort. After 10 of 267 replies hit the shorter limit, we doubled the decision cap to 3,000 tokens. See the [calibration record](NOTES_STUDY.md#what-changed-before-the-first-run).

The first report, [notes-study-run-1.json](../results/notes-study-run-1.json), scored 3,240 tests with no forfeits, 1.4% invalid replies and 158 fallbacks. Practice-kingdom scores peaked at 0.151 after ten games and fell to 0.065 after 50. The gain over starting notes was +0.062 on the practice kingdom and +0.001 with held-out cards. The [intervals across three notebooks](NOTES_STUDY.md#november-30-practice-against-bots) all included zero. We shortened practice and collected more notebooks.

## December 1–3. Who wrote the guide?

The figures below come from the dated entries in [NOTES_STUDY.md](NOTES_STUDY.md). We lack the game records to recompute them.

- [December 1](NOTES_STUDY.md#december-1-more-independent-notebooks). After 25 games against bots, the mean score on the practice kingdom rose from 0.005 to 0.134. Five of ten notebooks improved. We tried replacing the bots with a peer.
- [December 2](NOTES_STUDY.md#december-2-two-learners). The resulting notebooks won none of 600 games against bots. The gain against an unpracticed copy was +0.059 (95% interval −0.099 to +0.217).
- [December 3](NOTES_STUDY.md#december-3-supplying-a-strategy). Another 25 games against a learner brought the bot score to 0.019. Practicing against a copy with the guide yielded 0.067. Supplying the guide directly yielded 0.613 (95% interval 0.459 to 0.766 over 20 deals). We separated tests of writing the notes from tests of using them.

## December 28. What this copy can establish

The [earlier three-way comparison](archive/RESEARCH_PLAN.md) with a player prepared on public records never ran.

A side test asked whether training on card games helps with stocking a shop. It yielded no usable result and isn't part of this copy.

For this release we paraphrased card descriptions, removed artwork with unknown provenance and rebuilt the [scripted demo](../app/web/demo.json). The original model prompts and deals can't be reproduced exactly from these files.

## What's next

We rehearsed the [first two tests](NOTES_STUDY.md#follow-ups-without-reported-outcomes) with scripts. Neither has run on the model yet.

1. **Test the writing step alone.** Have the model rewrite notes from the same games twice. Compare the usual recap with one that groups purchases by how many coins the player had.
2. **Try the guide on other kingdoms.** Compare the guide with empty notes on kingdoms that mix the practice cards with a few others, and on kingdoms with cards set aside for testing.
3. **Compare notes with training.** If the first two tests warrant it, [train the model](archive/HILLCLIMB_PLAN.md) on the same games and see whether notes or weight updates help more on new kingdoms.
