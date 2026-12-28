# Review of domray

On 2026-11-06 we inspected [domray](https://github.com/aronsar/domray/tree/1e1c857da3ba57cd85b49706d32205910c74a79f) and [DomRL](https://github.com/benzyx/DomRL/tree/b0820cb7207272c5162ba0232a625335b7403ab6). The [recorded probes](../../research/domray-probes.json) used isolated definitions and stub players.

- Changing the order of unseen cards changed a player's view. A combined list also exposed cards belonging to the opponent.
- A duplicated index executed a move twice. A negative index also selected a move.
- The two equal-score cases disagreed with the turns-based tiebreak. Source inspection also suggested the game could stop during the final turn.

The neural buyer used a narrower input. These findings don't show that it saw deck order. We couldn't establish which checkpoint produced the [paper's results](https://arxiv.org/abs/2405.06846). We used the [policy reference](../../research/vendor/domray/README.md) for scripted comparisons and built a separate rules engine.
