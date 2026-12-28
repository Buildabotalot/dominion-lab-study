# Rules evidence ledger

We checked engine 0.2.0 on 2026-11-10 against the [official second-edition rules](https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1131620/manuals/Dominion-2nd-Edition-Rules.pdf?t=1738861920), especially Card Notes, printed pages 12–14. Independent review remains open.

Use the test names below to find each check in [engine.test.js](../app/test/engine.test.js).

| Card | Fixture and expected result |
| --- | --- |
| Cellar | `Cellar: batch discard…`, `Interaction: Cellar can redraw…`, two discards, two draws |
| Chapel | `Chapel: optional zero…`, 0–4 hand cards |
| Council Room | `Council Room: own four…`, four own draws, one private opponent draw |
| Festival | `Village, Market, Laboratory and Festival…`, two Actions, two total Buys, two coins |
| Gardens | `Scoring: equal VP…`, nine cards score zero, ten score one |
| Laboratory | Arithmetic fixture, two draws, one remaining Action |
| Market | Arithmetic fixture, draw, Action, Buy, coin |
| Merchant | `Merchant bonuses stack…`, Mine interaction, first Silver only |
| Militia | `Militia: defender controls…`, reaction timing, discard to three |
| Mine | `Mine and Remodel…`, Merchant interaction, optional trash, gained Treasure in hand |
| Moat | `Smithy and Moat draw…`, reaction timing, reveal before attack effects |
| Remodel | `Mine and Remodel…`, mandatory trash when possible, discard destination |
| Smithy | `Smithy and Moat draw…`, three draws |
| Village | Arithmetic fixture, draw, two remaining Actions |
| Witch | `Witch: draws two…`, reaction timing, attacker draws even when the defender blocks the Curse |
| Workshop | `Workshop: supply gain…`, cost ceiling four, discard destination |

## Shared rules and adversarial checks

| Contract | Evidence |
| --- | --- |
| Setup / supplies | `Setup: legal supply counts…`, unsupported configuration checks |
| Draw / reshuffle / conservation | `Reshuffle: exhausted deck…`, legal-action fuzzing, stress command |
| Turn end / scoring | Both `Endgame:` fixtures, `Scoring: equal VP…`, independent terminal score and winner recomputation in the model runtime |
| Legal information | `Privacy:` fixtures, Cellar/cleanup checks, actual Responses wire comparison in [runtime.test.js](../app/test/runtime.test.js) |
| Invalid/repeated requests | `Validation:` fixtures, runtime tool/actor rejection and restart tests |
| Failure accounting | Explicit truncation, replay quarantine, uncertain-charge reservations and study missing-outcome bounds |

## Why attack timing changed

The previous engine drew cards for Witch and added coins for Militia before asking the defender about Moat. That exposed a draw or reshuffle too early. Engine 0.2.0 pauses as soon as a player attacks. Once the defender responds, the attacker gets the benefit and the engine applies any unblocked effect. We corrected a test that expected the old timing. A separate test now checks shuffle state, events, hand sizes and attacker benefits. Replaying an old experiment requires the matching engine version.

## Comparison with another engine

The [comparison script](../app/scripts/reference-check.js) checks 15 source and license hashes before loading Pyminion at revision `707b48263fef33fd276eb6949229399fa2d852fc`. The [historical check](archive/VALIDATION.md) ran 30 cases. The final states agreed in all 29 comparable cases. When Workshop had no affordable card to gain, Pyminion raised an assertion error.

The cases cover every supported kingdom card. They include optional choices, an empty Curse pile, two Merchants with two Silvers, Gardens at nine, ten and twenty cards, Merchant followed by Mine and the new Silver, draws with too few cards left and Remodel with an empty hand.

In five cases Pyminion had already applied the attacker's benefit when the defender chose whether to reveal Moat. The final states matched even though the two engines revealed information at different times. We kept the timing from the rulebook and test it separately.
