# Sources and reuse limits

Our own code and docs are under the [MIT license](../LICENSE). It doesn't cover the material below that belongs to others.

## Dominion

The game and card names belong to their owners. The [second edition rulebook](https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1131620/manuals/Dominion-2nd-Edition-Rules.pdf?t=1738861920) informed the rules checks. The [card descriptions](../app/src/cards.js) are our own summaries. Nobody has approved or endorsed this project.

## Code and strategies

- The [domray policy](../research/vendor/domray/provincial_agent.py) is the only third-party source file bundled for comparison. We kept the [MIT notice](../research/vendor/domray/LICENSE) from domray's environment directory. The [vendor record](../research/vendor/domray/README.md) gives the revision, file hashes and the one comment change.
- The policy priorities come from [techmatt/Provincial](https://github.com/techmatt/Provincial/tree/3e636570d7ef359b823cb0dab3c5f8c3f1cb36b2), which GitHub lists as MIT, with a few that domray added. Our [JavaScript adaptation](../app/src/paper-bots.js) uses those priorities for the supported cards.
- The [published menus](PAPER_BASELINES.md) inspired the bots and the hand-written strategy. We didn't distribute the paper, the upstream engine or a trained checkpoint. See [the source review](archive/OPEN_SOURCE_REVIEW.md) for projects inspected during design.
- [Pyminion](../research/pyminion-reference.json) and the [other engine probe](../research/check-chelsea-reference.py) require external source. The latter engine had no verified reuse license. The comparison scripts don't bundle either engine.
