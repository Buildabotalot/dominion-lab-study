# Faults found during implementation

In the November 12 native relay, reading history advanced the cursor before delivery. A simulated lost reply caused a retry to return no events. We have no evidence that this happened during play. The tool runtime uses explicit history cursors. The [native pilot](PILOT.md) lists the separate ordering leak that did affect play.

A review also found that the final Estate purchase in game ten was unnecessary. Buying Province alone would have won 53–52. The recorded combination won 54–52. A player's explanation can overstate what a purchase achieved.

On November 21 we reproduced four faults. A resumed child could belong to a different deal or session. Simulated HTTP responses could appear as live results. Scripted scoring checked points without verifying the winner independently. Deleted filenames survived outside the memory quota. We now check the starting state and session against the schedule, record the transport, recompute winners and remove stale file metadata. The [review record](validation-evidence.json) also documents the change to exclude empty reads from retrieval counts.

We later bound the scripted opponent to the saved setup on restart. These checks cover the full-turn runtime. The [Notes command](../SPEC.md#saving-and-restarting) saves progress differently.
