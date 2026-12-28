import test from "node:test";
import assert from "node:assert/strict";
import {
  newGame,
  applyAction,
  assertInvariants,
  observe,
  history,
} from "../src/engine.js";
import { KINGDOMS } from "../src/cards.js";
import { KINGDOM_CARDS } from "../src/kingdom-config.js";

test("Adversarial legal-action fuzzing: 30 preset/custom games preserve conservation, counters and both players' observation isolation", async () => {
  let actions = 0,
    completed = 0;
  const customSets = new Set();
  for (let game = 0; game < 30; game++) {
    let random = game + 17;
    const roll = (n) => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return random % n;
    };
    let kingdom = KINGDOMS[game % 10].cards;
    if (game >= 10) {
      const pool = [...KINGDOM_CARDS];
      for (let i = pool.length - 1; i > 0; i--) { const j = roll(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      kingdom = pool.slice(0, 10).sort(); customSets.add(JSON.stringify(kingdom));
    }
    let s = await newGame({ kingdom, seed: `fuzz-${game}`, first: game % 2 });
    for (let step = 0; step < 600 && !s.result; step++) {
      const d = s.pending,
        options = [...d.options];
      for (let i = options.length - 1; i > 0; i--) {
        const j = roll(i + 1);
        [options[i], options[j]] = [options[j], options[i]];
      }
      const count = d.min + roll(d.max - d.min + 1),
        selection = options.slice(0, count).map((o) => o.id);
      s = (
        await applyAction(s, d.actor, {
          decisionId: d.id,
          requestId: `f_${step}`,
          selection,
        })
      ).state;
      assertInvariants(s);
      actions++;
      if (step % 50 === 0) {
        const altered = structuredClone(s);
        altered.players[0].deck.reverse();
        altered.players[1].deck.reverse();
        for (const actor of [0, 1]) {
          assert.deepEqual(observe(s, actor), observe(altered, actor));
          assert.deepEqual(history(s, actor), history(altered, actor));
        }
      }
    }
    if (s.result) completed++;
  }
  assert.ok(actions > 5000);
  assert.ok(completed > 0);
  assert.ok(customSets.size >= 15);
});
