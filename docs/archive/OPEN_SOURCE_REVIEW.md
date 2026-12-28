# Earlier source reviews

On 2026-11-06 we examined [domray](DOMRAY_AUDIT.md). [Clocktower](https://github.com/dwarkeshsp/clocktower/tree/9fa9773bdcab793d972c6a42e614d3f8f32f12db) informed the separation of player history and researcher replay. [OpenSpiel](https://github.com/google-deepmind/open_spiel/tree/3c5361621d8b0fc05fc0456604d8fada7096a2cb) distinguishes full state from observations. [PettingZoo's testing guide](https://pettingzoo.farama.org/content/environment_tests/) suggested comparing independently created games with the same actions and seeds. The guide was unpinned.

On 2026-11-10 we added the [Pyminion comparison](VALIDATION.md). On 2026-11-12 we reviewed several general agent frameworks, among them [Verifiers](https://github.com/PrimeIntellect-ai/verifiers/tree/229515339b83de72217ade1b6bb80f386e9958f7). They helped separate researcher tools and scoring from what a player may see. We didn't import any of them.

On 2026-11-21 we rejected a [candidate engine](https://github.com/chelsea0x3b/dominion/tree/e913b249343c7c9f0ca383d057c5be34d2066131). The [isolated probe](../../research/check-chelsea-reference.py) found eight cards in ordinary kingdom piles and 20 Curses where the two-player setup needs ten of each. The engine also let players buy and play actions with zero buys or actions left. We found no license in the inspected tree and included none of its code.
