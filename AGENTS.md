# Working on Dominion Lab

Read [the system description](docs/SPEC.md), [player visibility](docs/THREAT_MODEL.md) and [study record](docs/NOTES_STUDY.md) before changing experiments. Use scripted opponents or offline mocks for development. Keep the core dependency-free.

- Keep engine state, hidden randomness, source access, researcher logs and administrative tools out of player requests. Check the serialized request. Add rules fixtures and tests that change hidden state while holding visible information fixed.
- Freeze the kingdom, rules, prompt, interface, memory policy and scoring before comparing players. Record the model, seat and private deal reference. Preserve attempt identity on resume. Report unfinished games, protocol forfeits and infrastructure failures separately.
- Keep each player's notes separate. Freeze the assigned notebook for evaluation. A probe cannot update another probe or its parent. Label supplied strategies explicitly.
- Build training examples from the acting player's view before the decision. Split games and kingdom families before extracting turns. Keep later observations and outcomes out of prompts. Blind and balance the order of human comparisons.
- Keep credentials, run data and private replays out of version control. The scripted example in `app/web/demo.json` is for researchers only.
- Cite upstream revisions. Separate proposals, software checks and measured results. Record changes, tests and limitations.
