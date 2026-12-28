# Fixed opponents

The [scripted policies](../app/src/paper-bots.js) use buying menus from Table 2 of [the Dominion study](https://arxiv.org/abs/2405.06846) and priorities from [the pinned domray reference](../research/vendor/domray/README.md). We didn't reproduce the published training run, trained player or evolutionary optimizer.

All six policies buy Province when possible. They consider Duchy with fewer than three Provinces left and Estate with fewer than two. Otherwise they try the following purchases in order, skipping unavailable cards and exhausted quotas.

| Policy | Buying order after scoring cards |
| --- | --- |
| Big Money | Gold, Silver |
| Big Smithy | Gold, one Smithy, Silver |
| Big Militia | Gold, one Militia, Silver |
| Double Witch | One Witch, Gold, another Witch, Silver |
| Village and Smithy | Gold, five Smithies, one Militia, five Villages, Silver |
| Provincial menu | One Witch, Gold, one Militia, another Witch, three Markets, Silver |

Gold and Silver each have a limit of 99. Quotas count gains during this game, even if the player later trashes the card. The adaptation fixes a Duchy spelling error, breaks ties in menu order and supplies legal choices for mandatory gains. The [comparison test](../app/test/paper-baselines.test.js) checks 168 purchase cases against the Python helper with stub lookups. It doesn't compare full games.

Run `npm run baseline:eval -- 3 24` for a new scripted tournament. It writes a schedule and an HTML report locally. It also compares up to five purchases at one selected state, holding the hidden cards fixed and varying future shuffles. Starting again creates a new tournament. See [the recorded results](archive/BASELINE_RESULTS_2026_11_21.md).
