# How Dominion Lab works

Last updated 2026-12-28

The [Notes study](NOTES_STUDY.md) tests what a model can carry between games in a short piece of text. The app also supports human play, scripted tournaments and an earlier experiment where the model controlled a whole turn. Those experiments give the player different information and different jobs.

## The game

[Engine 0.2.0](../app/src/engine.js) implements two-player games with a subset of the second edition base set. Each player shuffles seven Coppers and three Estates and draws five cards. The shared supply starts with 46 Coppers, 40 Silvers, 30 Golds, eight each of Estate, Duchy and Province, and ten Curses.

A kingdom uses ten distinct piles from the [card definitions](../app/src/cards.js). Each has ten cards except Gardens, which has eight.

- The practice kingdom contains Cellar, Market, Merchant, Militia, Mine, Moat, Remodel, Smithy, Village and Workshop.
- Chapel, Council Room and Witch complete the smaller study pool.
- Festival, Gardens and Laboratory are reserved for the panel with held-out cards.

A turn starts with one action and one buy. Actions can change those counts, draw cards or affect the opponent. The player spends treasure during the turn and buys from the supply. Most gains go to the discard pile. At cleanup the player discards cards in hand and in play, then draws a new hand. When a draw needs more cards, the engine shuffles the discard pile.

An attack pauses for the defender before any effect. Revealing Moat blocks the attack on that player. The attacker still draws with Witch or gets coins with Militia. The [rules ledger](RULES_LEDGER.md) maps each card to tests.

The game ends after the turn if the Province pile or any three supply piles are empty. Score all owned cards. Estate, Duchy and Province give one, three and six points respectively. Each Curse costs a point. Each Gardens scores one point per complete group of ten owned cards. On equal points, fewer turns wins. Equal turns mean a draw.

## Who sees what

The engine owns both hands, deck order, pending effects and separate shuffle streams. A [player view](../app/src/engine.js) includes that seat's hand and draw pile count, the public piles and trash, played cards, discard tops, hand sizes, counters and turns. Only the player who must act gets the pending choice. Private draws stay in that player's history. The opponent sees the size and public top of a discard batch.

A request identifies the current decision and selected options. The engine checks the actor, allowed fields, number of choices and duplicates before applying a move. Repeating a request ID with the same move returns its recorded result. Conflicting reuse fails. A defender can be the next actor even during the other player's turn.

The [Notes prompt](../app/src/notes-player.js) is narrower. It shows rules, card descriptions, supply counts, turn information, the current question and numbered options. It also shows both players' total holdings, reconstructed from starting cards and public gains and trashing. These counts don't locate cards in hands or draw piles. The model gets no engine object, seed, future order, live score feed, replay, researcher tools or opponent notes. See the [visibility checks](THREAT_MODEL.md).

## One decision and one notebook

1. The [game runner](../app/src/notes-study.js) asks Inkling 2 Mini only about buys and gains. A fixed routine handles actions, treasure, reactions and other selections, including which card to trash.
2. Each request includes the assigned notebook directly. The prompt asks for a short reason and a numbered choice. The parser checks the last matching choice against the menu. It doesn't grade the reason. An unusable answer gets one retry. Another failure ends buying if possible or selects the first required option. More than three such fallbacks for the tested player in a game count as a forfeit. The scorer assigns zero even if the board finishes.
3. Before practice the model writes a starting notebook. After each game it gets its previous text and a recap with the kingdom, starting order, both players' gains by turn, scores, turn counts and outcome. The new text replaces the old. The prompt requests at most 400 words. Code clips at 3,200 characters and stops on an empty notebook.
4. Evaluation freezes the text. Each game starts independently and cannot update another test or its parent. A no-notebook test uses an empty field. The guide condition supplies a [human-written strategy](../research/hillclimb/expert_notebook.txt) in the same field, which the prompt describes as the player's own.

The [current settings](../research/hillclimb/protocol.json) use low reasoning effort, up to 3,000 completion tokens per decision and 4,000 per notebook. Temperature is 0.7 in practice and 0 in tests. The model's weights stay fixed. Training settings elsewhere in that file describe proposed work.

## Opponents and comparisons

Big Money buys treasure to reach Provinces. Big Smithy adds one draw card. Big Militia adds one attack instead. All switch to cheaper scoring cards near the end. [Six published buying menus](PAPER_BASELINES.md) and the app's [other bot families](../app/src/opponents.js) support comparisons. Scripts use fixed rules and never learn from notes.

- **Bot practice.** The current schedule gives each of ten independent notebooks 25 games. Each condition faces every bot in both starting orders on 20 deals per panel. One panel repeats the practice kingdom. Another draws new kingdoms from the smaller pool. The third includes at least one held-out card per kingdom. The first run used a different schedule.
- **Pair practice.** Two copies learn separately, or one partner keeps the guide unchanged. Only the first learner's notebook goes to a fresh test player. It faces the bots on ten deals and an unpracticed copy on 20. The longer study continues the same pairs to 50 games. The direct guide test skips practice and uses 20 deals per opponent type.
- **Controls.** The [scheduler](../research/hillclimb/notes_schedule.py) separates practice and test deals. Conditions reuse test deals and starting orders. Different moves can change later draws. The scripted rehearsal ignores notes, so paired scores should coincide. Rewriting old game records and trying the guide on other kingdoms have separate runners. No live results for those tests are included.

## Scores and uncertainty

A win, draw and loss earn 1, 0.5 and 0 match points. Learning gain compares a practiced notebook with its own starting text. The empty condition measures play without any notes. Secondary measures include final victory points per own turn and the first own turn reaching 15 points.

[Retention analysis](../research/hillclimb/retention.py) averages seats and bots within a kingdom and deal, then bootstraps paired differences across those blocks. It reports the ratio of transfer gain to practice gain only when the practice interval lies above zero. A separate t interval across notebook gains asks how much the result varies across practice histories. [Pair analysis](../research/hillclimb/pair_report.py) uses notebooks for learning comparisons and deals for the single hand-written guide. An interval over deals cannot establish that other notebooks would do as well.

Reports count unfinished rows separately and score completed rows. A provider error can stop a game before a row exists. Check the schedule against recorded attempts before interpreting results. A truncated board has no official winner.

## Running offline

Only `--live` allows a command to contact a model provider, including for an access check. The [scripted check](NOTES_STUDY.md#run-a-scripted-check) runs with `npm run notes:smoke`. For a manual rehearsal, set `NOTES_STUDY_REHEARSAL=1` before the Node command. This selects scripted replies even if a key is present.

```sh
NOTES_STUDY_REHEARSAL=1 node app/scripts/reply-probe.js
NOTES_STUDY_REHEARSAL=1 node app/scripts/notebook-diagnostic.js
```

The same setting works with `notes-study.js` and `endgame-positions.js eval`. Building positions is always offline. Scripted replies can't measure a model's token use. For a remote run, unset the rehearsal variable and add `--live` to the command.

The older full-turn runners use `npm run model:mock` and `npm run study:mock` offline. Their remote commands require an explicit flag and a reviewed manifest, as in `npm run model:run -- --live --manifest FILE` and `npm run study:live -- --live --manifest FILE`. Existing budget and notebook checks still apply.

For the older pilots, use `node app/scripts/NAME.js` from the project root.

| Script | Offline option | Provider access |
| --- | --- | --- |
| `pilot-check.js` | Omit `--check-access` | Add `--live --check-access` to the manifest and notebook arguments |
| `compatibility-game.js` | `npm run study:offline-smoke` | `--live MANIFEST DIRECTORY` |
| `muse-pilot.js` | `--plan` | `--live --run private/PILOT_DIRECTORY` |
| `muse-matched.js` | `npm run study:mock` for a scripted study | `--live private/STUDY_DIRECTORY` |
| `sonnet-series.js` and `sonnet-both.js` | `--rehearse` | `--live` with `--limit-usd=N` on first launch |
| `gameplay-job.js` | `--run rehearsal` | `--run live --live` for a queued job |

## Saving and restarting

The [Notes command](../app/scripts/notes-study.js) saves practice progress, notebook snapshots, test rows and decision journals locally. Repeat the same command with the original schedule and output directory. It skips recorded test keys and continues from saved practice notebooks. It checks the stage, rehearsal flag and a digest of settings, selected player files and the guide. Concurrency can change. The digest doesn't cover the schedule or every engine file. Preserve both. Writes across files aren't atomic. Check for missing or duplicate rows after an abrupt stop. An interrupted game may run again.

The earlier [full-turn runtime](../app/src/model-runtime.js) uses a different recovery system. Each seat has a conversation, private text files and tools for reading, writing and summarizing. A study can restore a whole session, copy just the notebook or start fresh. It journals requests and responses before applying effects, locks out other writers and verifies the saved attempt against the schedule on resume. An unresolved provider request pauses the run. [Recovery tests](archive/JOURNAL_RECOVERY.md) cover this path. Run `npm run study:mock` for a scripted example.

## What the checks establish

The [scripted runner](../app/src/runner.js) checks replay, card conservation and terminal scoring. The local server binds to loopback and assumes one trusted researcher. The dashboard and replay viewer can show both seats' past views. Never give those exports to players. Tests exercise selected rules and serialized requests. They cannot rule out every implementation error, previous model knowledge or dependence on a particular opponent.
