# Full-turn model runtime

The November 10 implementation used separate conversation histories and text stores. [Player tools](../../app/src/player-tools.js) expose the seat's view, legal actions, history and its own memory. The host binds the actor. When context fills, the player writes its own summary. A provider response can contain an optional annotation. A claimed memory reference alone doesn't establish that a tool returned text.

[The runtime](../../app/src/model-runtime.js) records a request before sending it and saves the response before processing its effects. It checks the board before feedback. Transport problems pause execution. An uncertain response keeps its reservation. [Recovery tests](JOURNAL_RECOVERY.md) use simulated providers.

Use `npm run model:mock` for a scripted player that goes through the tool interface. The [Muse pilot](OPENROUTER_PILOT.md) later tested a remote model. The [Notes runner](../SPEC.md) uses a different prompt and recovery path.
