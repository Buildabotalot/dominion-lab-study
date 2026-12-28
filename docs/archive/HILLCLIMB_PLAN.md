# Proposed training study

On 2026-11-28 we proposed changing model weights after the [Notes study](../NOTES_STUDY.md). We would compare an untouched model, a trained player and a player trained with shuffled rewards. Each would face new opponents and kingdoms. Later tests would change card costs or names and ask reasoning questions.

The [protocol](../../research/hillclimb/protocol.json) specifies training and evaluation settings. The repository includes kingdom splits, [reward calculations](../../research/hillclimb/advantages.py), [puzzles](../../research/hillclimb/probes.py) and [a game interface for a trainer](../../app/scripts/model-bridge.js). The schedule and scoring code don't establish a completed fit. There is no result for this training comparison.
