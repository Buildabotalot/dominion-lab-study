# Why build a rules engine?

The [source review](OPEN_SOURCE_REVIEW.md) identified problems with player views and turn endings. We chose explicit pending decisions so the game could pause for a reaction or restart in the middle of a turn. We didn't complete the proposed comparison of three engines.

The trusted host keeps the game state. It projects each player's observations separately and validates the next decision. A saved game can be replayed under its original rules. The [current rules ledger](../RULES_LEDGER.md) lists the supported cases.
