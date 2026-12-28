# Controlled notebook pilot

The [training design](../../experiments/controlled-training.example.json) gives the learner five games against Big Smithy on Witching hour. Export the final notebook without editing it. The [probe design](../../experiments/controlled-probes.example.json) compares that notebook with empty files on six unseen deals. The learner starts three pairs. The two conditions share a deal and seat, with randomized order. Each probe gets a fresh conversation and can change only its own copy.

The primary score is the mean within-pair difference in match points. Count missing outcomes and bound their effect. Check initial sessions against the schedule. Keep a completed board separate from a failure during reflection.

The [scripted rehearsal](../../results/scripted-notebook-control.csv) produced identical outcomes in all six pairs. The learner ignored notes.
