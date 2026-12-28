# What players can learn

The trusted host owns the engine, shuffle streams, scorer and researcher reports. Player messages and files are untrusted. The browser is a researcher interface. A model must never use it as a tool.

## Protect hidden information

The engine sends each player a detached view and filters events by seat. A model can remember public gains, infer holdings and see cards it legally draws. It cannot inspect the other hand, future order, shuffle records or engine storage. Even the ordering of keys in a final card count can disclose information, so terminal counts use a fixed order.

The [full-turn tests](../app/test/terminal-privacy.test.js) change hidden information and compare complete serialized provider requests. [Runtime checks](../app/test/runtime.test.js) also exercise forbidden tools and other players' memory. [Notes tests](../app/test/notes-study.test.js) check prompts and the chat request format. Notes supplies total holdings reconstructed from public events. It does not give the model a simulation tool.

## Protect the result

A model selects from the acting player's legal menu. The host rejects stale or malformed choices and checks replay and final scoring. A terminal board and a successful postgame response are different observations. Keep both when reflection fails. A truncated game cannot become a win based on its current score. The [study rules](SPEC.md#one-decision-and-one-notebook) specify how invalid replies affect match points.

The host gives an evaluation only its assigned memory. Probe files cannot change a sibling or parent. Journal recovery tests apply to the earlier tool runtime. The Notes runner has [separate restart limits](SPEC.md#saving-and-restarting).

## Limits

Scripted policies run as trusted code in the host process. This setup doesn't isolate arbitrary bot programs or defend against a compromised host. The local server assumes one trusted user. Never publish its runtime directory. Provider logs, timing channels and prior exposure to Dominion strategies remain outside these checks.
