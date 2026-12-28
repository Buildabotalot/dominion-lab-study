// Development example. These public seeds are reserved for grader development.
import assert from "node:assert/strict";
import { newGame, observe, applyAction } from "../src/engine.js";
import { KINGDOMS } from "../src/cards.js";
import { compareFixedState } from "../src/fixed-state.js";

const kingdom = KINGDOMS.find(k => k.id === "witching-hour");
const policies = ["paper_big_smithy", "paper_village_smithy"];
const sampleSize = 16;
const results = policies.map(continuation => ({continuation, worlds:0, silverWins:0, smithyWins:0, silverOnly:0, smithyOnly:0}));

for (let i = 0; results[0].worlds < sampleSize; i++) {
  let state = await newGame({kingdom:kingdom.cards, seed:"rubric-development-opening-" + i});
  if (state.players[0].hand.filter(card => card === "Copper").length !== 4) continue;
  while (state.pending.kind === "treasure") {
    const decision = state.pending;
    const option = decision.options.find(o => o.card) ?? decision.options.find(o => o.action === "end");
    state = (await applyAction(state, 0, {requestId:"prep" + state.ledger.length,
      decisionId:decision.id, selection:[option.id]})).state;
  }
  const view = observe(state, 0);
  assert.equal(view.turn, 1);
  assert.equal(view.coins, 4);
  assert.equal(view.decision.kind, "buy");
  const candidates = ["Silver","Smithy"].map(card => view.decision.options.find(o => o.card === card).id);
  for (const row of results) {
    const comparison = await compareFixedState(state, {candidates, seeds:["rubric-development-future-" + i],
      profiles:[{family:row.continuation}, {family:"paper_big_smithy"}]});
    assert.ok(comparison.outcomes.every(o => o.status === "completed" && Object.values(o.checks).every(Boolean)));
    const [silver,smithy] = comparison.outcomes.map(o => Number(o.matchPoints === 1));
    row.worlds++;
    row.silverWins += silver;
    row.smithyWins += smithy;
    row.silverOnly += Number(silver > smithy);
    row.smithyOnly += Number(smithy > silver);
  }
}
console.log(JSON.stringify({kingdom:kingdom.id, opponent:"paper_big_smithy", results, apiSpendUSD:0},null,2));
