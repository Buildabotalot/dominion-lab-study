// How well do the rules in expert_notebook.txt score when a script follows them exactly?
// Big Smithy has the same buying rules, so it stands in for a perfect reader of the guide.
// Run from the project root: node research/hillclimb/guide_by_script.mjs [games per opponent]
import { readFile } from 'node:fs/promises';
import { newGame, applyAction, observe, history } from '../../app/src/engine.js';
import { choosePaperBot } from '../../app/src/paper-bots.js';

const protocol = JSON.parse(await readFile(new URL('./protocol.json', import.meta.url)));
const games = Number(process.argv[2] ?? 200);
if (!Number.isInteger(games) || games < 2 || games % 2) throw new Error('Games per opponent must be an even number.');

// Play one game and return 1, 0.5 or 0 for the first player in the list.
async function play(bots, first) {
  let state = await newGame({ kingdom: protocol.fixed_kingdom, names: bots, first });
  for (let step = 0; !state.result; step++) {
    if (step === 3000) throw new Error('A game did not finish.');
    const seat = state.pending.actor;
    const view = observe(state, seat);
    const { selection } = choosePaperBot(view, history(state, seat), bots[seat]);
    ({ state } = await applyAction(state, seat, { decisionId: view.decision.id, requestId: `r${step}`, selection }));
  }
  const { winners } = state.result;
  return winners.length === 1 ? Number(winners[0] === 0) : 0.5;
}

let sum = 0;
for (const opponent of ['paper_big_money', 'paper_big_militia', 'paper_big_smithy']) {
  let score = 0;
  for (let game = 0; game < games; game++) score += await play(['paper_big_smithy', opponent], game % 2);
  console.log(`${opponent}: ${(score / games).toFixed(3)}`);
  sum += score / games;
}
console.log(`Mean: ${(sum / 3).toFixed(3)} over ${games * 3} games`);
