# Dominion Lab

**A language model played well with a good strategy in its notes. The notes it wrote itself, even after 25 games against that strategy, barely helped.**

With a hand-written buying guide, Inkling 2 Mini scored 0.613 against three scripted opponents in the card game Dominion. A script following the same guide also scored 0.613, in a separate run of 12,000 games. With notes it wrote itself, after 25 games against a player using that guide, it scored 0.067.

## The problem

People who build AI agents often let the agent keep notes, hoping it gets better with practice while the model itself stays the same. It's hard to tell if that works. The agent may have known the answer already, or the notes may only fit the case it practiced on.

So we ask three things. Does a model get better at a game by playing it and rewriting its notes? If it doesn't, does it fail at using notes or at writing them? And does what it learned still help when the game changes?

## The approach

Dominion fits because each game adds ten types of cards, called a kingdom, to the same seven basic ones. Swapping the ten makes a new problem with the same rules. A card you buy now changes what you can draw later, so one good purchase isn't enough.

1. **Practice.** The model plays 25 games and rewrites its notes after each one.
2. **Freeze.** The notes stop changing.
3. **Test.** A fresh copy of the model gets only those notes and plays new deals, going first in half of the games.

The model decides which cards to buy or gain and a script does the rest, so a score says something about strategy and not about handling the rules. Notes from practice are compared with playing without notes and with the notes the model wrote before its first game. The guide is compared with playing without notes.

## What we found

A win counts 1, a draw 0.5 and a loss 0. The table is for the practice kingdom.

| Notes the model played with | Score against the scripts |
| --- | ---: |
| None | 0.000 |
| Its own, after 25 games against another learner | 0.000 |
| Its own, after 50 games against another learner | 0.019 |
| Its own, after 25 games against a player with the guide | 0.067 |
| [The hand-written guide](research/hillclimb/expert_notebook.txt), without practice | 0.613 |

- **It can use good notes.** The guide's 95% interval is 0.459 to 0.766 over 20 deals. [A script that follows the guide's rules](research/hillclimb/guide_by_script.mjs) scored 0.613 over 12,000 games.
- **The weak spot is probably writing them.** The ten learners lost 234 of 250 games to players with the guide. All of them then named the right cards in their notes, and they still rarely bought the Smithy the guide asks for. The recap they get after each game could be the cause too, and that's what we test next.
- **Practice helped a little at best.** The gain from playing against the guide was +0.060, with a 95% interval of −0.021 to +0.141, so it could be nothing. Practice against the scripts themselves did more, 0.005 to 0.134.
- **It's unclear how much carries over.** In the first run we also tested on other kingdoms after 50 games of practice. The gain was +0.074 on kingdoms that mix the practice cards with one to three others (95% interval over deals +0.050 to +0.097), and +0.001 on kingdoms that include cards we'd set aside for testing (−0.074 to +0.064). With only three sets of notes in that run, neither is certain.

This is one model, one practice kingdom and a small set of decisions. The December scores come from the [study record](docs/NOTES_STUDY.md). The game logs behind them aren't included, so you can check the method here but not recompute those scores. The [first run's numbers](results/notes-study-run-1.json) are included.

## What's built

- A rules engine for part of the base game. It keeps hidden cards hidden, and its rules were compared with another open source engine, with the differences written down.
- Scripted opponents, a dashboard where you can play, and a viewer for replays.
- The study runner. It schedules deals, saves the notes along the way, picks up after a crash and works out the intervals.

[How it works](docs/SPEC.md) has the details, and the [progress log](docs/PROGRESS.md) has what we tried and what went wrong.

## What's next

1. **Test the writing step alone.** Give the model the same 25 games again, once with the usual recap and once with that recap plus a list of what each player bought, grouped by how many coins they had. The second time, the model is also asked to compare the two players' purchases. If that helps, what it gets to see and is asked to do was at least part of the problem.
2. **Try the guide on other kingdoms.** It was written for one. This shows whether a written strategy helps when the cards change.
3. **Compare notes with training.** Only if the first two say it's worth it: let the model learn the same games through its weights and see which carries over better.

The first two are written and rehearsed with scripts. Neither has run on the model yet.

## Try it

You need Node.js 22 or newer to play. There's nothing to install and no key.

```sh
npm start
```

Open [the dashboard on your computer](http://127.0.0.1:8766) and choose **Play a game**. The ten saved games in it are between scripts and show the engine, not the study.

With Python 3.11 or newer as well, `npm test` runs the main checks and `npm run notes:smoke` plays through a tiny version of the study with a script in place of the model.

## About this project

This is an unofficial research project. Dominion belongs to its designer and publisher, who have nothing to do with it. [Sources and reuse limits](docs/SOURCES.md) lists what we built on. Our own code and docs are under the [MIT license](LICENSE). It doesn't cover Dominion's name, cards or rules, and the [borrowed buying rules](research/vendor/domray/README.md) keep their own MIT notice.
