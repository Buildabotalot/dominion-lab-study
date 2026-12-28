# Scripted tournament on November 21, 2026

Seven policies played all 21 matchups on two kingdoms with three deals per matchup and both starting orders. All [252 games](../../results/scripted-baselines.csv) finished. Each row below averages match points over 36 games per kingdom. A win earns one point and a draw earns half.

| Policy | Witching hour | First principles | Pooled |
| --- | ---: | ---: | ---: |
| Big Money | 0.319 | 0.389 | 0.354 |
| Big Smithy | 0.472 | 0.625 | 0.549 |
| Big Militia | 0.417 | 0.597 | 0.507 |
| Double Witch | 0.833 | 0.389 | 0.611 |
| Village/Smithy menu | 0.097 | 0.319 | 0.208 |
| Published Provincial menu | 0.833 | 0.819 | 0.826 |
| Existing engine heuristic | 0.528 | 0.361 | 0.444 |

Double Witch couldn't buy Witch on First principles. There its buying rules reduced to Big Money. These scores describe just three paired deals per matchup and kingdom.

At one six-coin purchase we compared five choices on 24 future shuffle streams each. All 120 continuations finished. Gold and Smithy each earned 0.875 points, Witch and ending buys each earned 0.833, and Silver earned 0.729. The continuations held the hidden starting position fixed. We fixed a replay issue with the prefix and [rechecked the saved games](validation-evidence.json). The repetitions add no independent observations.

A separate control using a synthetic notebook produced five identical pairs. A later [six-pair control](../../results/scripted-notebook-control.csv) used the exported notebook after scripted training. Neither policy read notes to choose moves. An attempted model baseline failed at CLI startup before inference.
