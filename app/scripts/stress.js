import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { newGame, applyAction, observe, history, assertInvariants } from "../src/engine.js";
import { replay } from "../src/runner.js";
import { KINGDOMS } from "../src/cards.js";
import { sampleOpponent, chooseOpponent, OPPONENT_FAMILIES } from "../src/opponents.js";
import { runtimeSourceDigest } from "../src/source-digest.js";

const games = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(games) || games < 1 || games > 10000) throw new Error("Choose 1–10000 free stress games.");
const root = `private/stress/${randomUUID()}`;
await mkdir(root, { recursive: true, mode: 0o700 });
const schedule = Array.from({ length: games }, (_, i) => ({
  id: randomUUID(), seed: randomBytes(32).toString("hex"), kingdom: KINGDOMS[i % KINGDOMS.length], first: i % 2,
  randomPolicy: i % 10 === 9,
  profiles: [sampleOpponent(OPPONENT_FAMILIES[i % 4]), sampleOpponent(OPPONENT_FAMILIES[Math.floor(i / 4) % 4])],
}));
await writeFile(`${root}/schedule.json`, JSON.stringify(schedule), { mode: 0o600 });
const report = { sourceDigest: await runtimeSourceDigest(), games, completed: 0, randomTruncations: 0, scriptedTruncations: 0,
  actions: 0, failures: [], coverage: {}, panel: {}, apiSpendUSD: 0,
  caveat: "Engineering stress and exploratory policy characterization, not independent conformance review or model evidence." };
for (const [index, item] of schedule.entries()) {
  let state = await newGame({ id: item.id, kingdom: item.kingdom.cards, first: item.first, seed: item.seed });
  const initial = structuredClone(state);
  let rollState = index + 17;
  const roll = (n) => { rollState = (Math.imul(rollState, 1664525) + 1013904223) >>> 0; return rollState % n; };
  try {
    for (let n = 0; n < (item.randomPolicy ? 600 : 3000) && !state.result && state.turn <= 160; n++) {
      const actor = state.pending.actor, view = observe(state, actor), events = history(state, actor);
      let selection;
      if (item.randomPolicy) {
        const choices = [...view.decision.options];
        for (let j = choices.length - 1; j > 0; j--) { const k = roll(j + 1); [choices[j], choices[k]] = [choices[k], choices[j]]; }
        selection = choices.slice(0, view.decision.min + roll(view.decision.max - view.decision.min + 1)).map((o) => o.id);
      } else selection = chooseOpponent(view, events, item.profiles[actor]).selection;
      report.coverage[view.decision.kind] = (report.coverage[view.decision.kind] ?? 0) + 1;
      state = (await applyAction(state, actor, { decisionId: view.decision.id, requestId: `stress_${n}`, selection })).state;
      assertInvariants(state); report.actions++;
      if (n % 50 === 0) {
        const changed = structuredClone(state); changed.players.forEach((p) => p.deck.reverse());
        assert.deepEqual(observe(changed, actor), observe(state, actor));
        assert.deepEqual(history(changed, actor), history(state, actor));
      }
    }
    const finalDigest = createHash("sha256").update(JSON.stringify(state)).digest("hex");
    await replay({ initial, ledger: state.ledger, finalDigest });
    if (state.result) {
      report.completed++;
      if (!item.randomPolicy) {
        const key = item.profiles.map((p) => p.family).join(" vs ");
        const cell = report.panel[key] ??= { games: 0, firstSeatPoints: 0, secondSeatPoints: 0 };
        cell.games++; const winners = state.result.winners;
        cell.firstSeatPoints += winners.length === 2 ? 0.5 : Number(winners.includes(0));
        cell.secondSeatPoints += winners.length === 2 ? 0.5 : Number(winners.includes(1));
      }
    } else if (item.randomPolicy) report.randomTruncations++;
    else report.scriptedTruncations++;
  } catch (error) {
    report.failures.push({ game: index + 1, error: error.message });
    await writeFile(`${root}/failure-${index + 1}.json`, JSON.stringify({ initial, ledger: state.ledger }), { mode: 0o600 });
  }
  if ((index + 1) % 100 === 0 || index + 1 === games) console.log(`${index + 1}/${games}: ${report.failures.length} failures, ${report.actions} transitions`);
}
await writeFile(`${root}/report.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(`Report: ${root}/report.json`);
console.log(`Completed ${report.completed}; random truncations ${report.randomTruncations}; scripted truncations ${report.scriptedTruncations}; API spend $0.`);
if (report.failures.length || report.scriptedTruncations) process.exitCode = 1;
