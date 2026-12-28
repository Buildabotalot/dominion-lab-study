# Two writers could recover the same lock

Two processes could both see a dead writer. The slower process could then remove the faster one's new lock. Both could write. The full-turn [journal](../../app/src/private-journal.js) now holds an exclusive recovery lock while it checks and replaces the stale one. A leftover recovery lock blocks further writes until someone verifies that all writers have stopped.

[Competing processes](../../app/test/journal-recovery.test.js) force that timing. [Crash tests](../../app/test/crash-process.test.js) stop a process after saving a reservation, response or tool dispatch. They check that recovery preserves the deal and avoids repeating a saved effect or resending an uncertain request.
