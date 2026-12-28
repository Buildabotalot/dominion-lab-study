# The Notes study

Study record for 2026-11-28 through 2026-12-03

Inkling 2 Mini bought a Smithy in every game when the notebook told it to get one. After playing against a copy that followed the same instructions, learners mentioned Smithy in their notes but rarely bought it. That gap led us to separate writing a strategy from following it.

This file preserves the study's dated observations. The first run has a [numeric report](../results/notes-study-run-1.json). For the second run and the December comparisons, the figures below survive only in the original study write-up, condensed here. The individual notebooks, requests and game records aren't distributed. Readers can check the design and calculations in code, but cannot recompute those later scores from this repository.

## Run a scripted check

Run `npm run notes:smoke` from the project root with Node.js 22 or newer and Python 3.11 or newer. It uses a scripted player and writes a fresh schedule each time.

To run the same steps manually and reuse the schedule for the guide comparison, use a shell with OpenSSL. Start in a clean checkout or choose new output paths.

```sh
HILLCLIMB_ROOT_SECRET=$(openssl rand -hex 32) python3 research/hillclimb/notes_schedule.py --out private/schedule.json
NOTES_STUDY_REHEARSAL=1 node app/scripts/notes-study.js smoke --schedule private/schedule.json --out private/smoke
cat private/smoke/smoke.json
```

Expect `scripted-rehearsal`, two practice games and six tests. To run the guide comparison on the same schedule, use the commands below. The script ignores notes, so scores should match between conditions.

```sh
NOTES_STUDY_REHEARSAL=1 node app/scripts/notes-study.js expert --schedule private/schedule.json --out private/expert
python3 research/hillclimb/pair_report.py private/expert --out private/expert/report
cat private/expert/report/summary.md
```

Keep the rehearsal flag. Without it the command stops unless you pass `--live` for a remote run. To resume, repeat the Node command without regenerating the schedule. See [recovery limits](SPEC.md#saving-and-restarting). The public [workflow](../.github/workflows/notes-study.yml) runs only the scripted check. The card descriptions and prompts have been edited for publication. These commands exercise the method with new deals.

## What changed before the first run

On November 28 we planned to practice on one kingdom and test the same buying policy on new deals and new kingdoms. Double Witch couldn't buy Witch on the practice kingdom. Its moves matched Big Money on all 40 rehearsal games. Big Militia differed in all 40, so it joined Big Smithy and Big Money. A [scripted rehearsal](../results/notes-study-rehearsal.md) gave zero gain in every panel across 3,240 tests.

On November 29 the first live check stopped at `provider_bad_response`. The client couldn't distinguish malformed data from a blank reply. We changed how it reads visible text and sends the completion limit. The [next check](../results/notes-study-smoke.json) used all 700 tokens and produced an empty starting notebook. No game started.

In the [reply probe](../results/reply-probe.jsonl), the two decisions at low reasoning effort took 329 and 400 completion tokens. The setting called none still used 1,449 and 1,564. We chose low. In an eight-game check, 10 of 267 decision replies reached the initial 1,500-token cap. We raised it to 3,000. The [protocol](../research/hillclimb/protocol.json) gives notebook writes 4,000 tokens.

## November 30, practice against bots

Run 1 tested three independent notebooks after up to 50 games each. The [original report](../results/notes-study-run-1.md) scored 3,240 games with no forfeits. It counted 1.4% invalid replies and 158 fallback decisions out of 93,769. An analysis after the run attributed 132 fallbacks to one 50-game notebook.

On the practice kingdom, mean match points rose from 0.003 with starting notes to 0.151 after 10 games, then fell to 0.147 after 25 and 0.065 after 50. The empty condition scored 0.000. Every notebook peaked at 10 or 25 games.

The table shows the change from starting notes to 50 games. The first interval resamples 20 matched kingdom and deal combinations in each panel. The second uses the three notebook histories. These estimates answer different questions.

| Test panel | Gain | 95% interval across blocks | 95% interval across notebooks |
| --- | ---: | ---: | ---: |
| Practice kingdom, new deals | +0.062 | +0.031 to +0.101 | −0.010 to +0.135 |
| New combinations from the 13-card pool | +0.074 | +0.050 to +0.097 | −0.014 to +0.162 |
| Kingdoms with held-out cards | +0.001 | −0.074 to +0.064 | −0.253 to +0.256 |

The [analysis code](../research/hillclimb/retention.py) also measures speed. A later analysis found 0.89 victory points per own turn for the empty player against 2.02 for its opponents on the practice kingdom. The 50-game gain over starting notes was +0.358 (95% interval +0.312 to +0.401 over blocks). The notebook intervals and speed comparison were follow-ups to the original report.

## December 1, more independent notebooks

Run 2 shortened practice to 25 games and increased the number of notebooks to ten. The fixed kingdom, test deals and opponents stayed the same. On that kingdom, mean match points rose from 0.005 before practice to 0.134 afterward. Five notebooks gained. The study record says all ten described buying treasure early, as the bots did. We wanted to see what would happen without a strong example to copy.

## December 2, two learners

Ten pairs practiced for 25 games each. Both players rewrote their own notes. A fresh copy then tested the first player's frozen notebook. Each condition played 60 games against bots and 40 against an unpracticed copy. We counted 250 practice games and 2,100 tests. All finished, with no forfeits and 0.3% invalid replies.

Against bots, the empty condition scored 0.000, starting notes scored 0.003 and practiced notes scored 0.000. The practiced players won none of their 600 games. Against an unpracticed copy, scores were 0.625, 0.551 and 0.610 respectively. Six of ten notebooks gained. The mean change from starting notes was +0.059 (95% interval −0.099 to +0.217 across notebooks).

With at least eight coins, the empty player bought Province on all 19 opportunities. The practiced players chose Province on 48% of 464 opportunities and Duchy on 37%. The learners had settled on a strategy that did poorly against the bots.

## December 3, supplying a strategy

The [guide](../research/hillclimb/expert_notebook.txt) spells out Big Smithy's buying rules by coin total and remaining Provinces. The [pair report](../research/hillclimb/pair_report.py) uses deals for the guide interval and independent notebooks for the practice intervals. All three follow-ups finished without forfeits.

- **Give the guide directly.** The comparison covered 320 tests, half with the guide and half without. With the guide the model scored 0.613 against bots (95% interval 0.459 to 0.766 across 20 deals). It won all 40 games against an unpracticed copy. It bought one Smithy in each of 160 games and chose Province on 813 of 814 opportunities with at least eight coins. [A script that follows the same buying rules](../research/hillclimb/guide_by_script.mjs) scored 0.613 against the same three bots, over 4,000 games each on December 28. Those are different deals, so equal scores don't prove the model followed the guide perfectly, only that we saw no loss from it. Without notes it scored 0.000 against bots and 0.625 against a copy.
- **Play against a copy holding the guide.** Learners lost 234 of 250 practice games. Their final notes scored 0.067 across 600 tests against bots and 0.771 across 400 against an unpracticed copy. Gains over their starting notes were +0.060 (95% interval −0.021 to +0.141) and +0.119 (−0.036 to +0.273). Four of ten improved against bots. All ten wrote about Gold, Silver and Smithy. They bought Gold at six or seven coins more often, but rarely bought Smithy.
- **Keep the two learners playing.** The same pairs played 250 more practice games and 1,000 new tests. At 50 games their notes scored 0.019 against bots (10 wins and three draws in 600 games) and 0.726 against a copy. The gain against a copy since game 25 was +0.116 (95% interval −0.116 to +0.348).

The gap is consistent with trouble turning observations into useful instructions. It doesn't isolate the cause. For example, the ordinary recap lists gains without grouping them by how much the player could spend.

## Follow-ups without reported outcomes

The `replay` stage would rewrite the same teacher games with or without a breakdown of purchases by coin total. The proposed larger writer is disabled for live use in the supplied settings. Rewritten notebooks would describe games played under earlier policies. The `expert-transfer` stage would compare the guide to empty notes on both new-kingdom panels. [Scoring code](../research/hillclimb/quick_report.py) exists for both. Neither has a live result here.
