import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { newGame, observe, history, applyAction } from '../src/engine.js';
import { runGame } from '../src/runner.js';
import { chooseOpponent } from '../src/opponents.js';
import { settle, labelPosition, harvestGame, pairPositions, positionMessages, gradePosition, summarizePositions } from '../src/endgame-positions.js';
import { renderDecision, fallbackSelection, parseForecast, scoreForecasts, REPLY_FORMAT, FORECAST_FORMAT } from '../src/notes-player.js';
import { playGame } from '../src/notes-study.js';
import { rehearsalClient } from '../src/notes-rehearsal.js';

const KINGDOM = ['Cellar', 'Market', 'Merchant', 'Militia', 'Mine', 'Moat', 'Remodel', 'Smithy', 'Village', 'Workshop'];
const seedFor = (n) => createHash('sha256').update(`endgame-test-${n}`).digest('hex');
const PROFILES = [{ family: 'paper_big_money' }, { family: 'paper_big_smithy' }];
const AGENTS = [{ name: 'Player', style: 'money', memory: {} }, { name: 'Opponent', style: 'money', memory: {} }];

// Step scripted games by hand, so the test holds the real states the labels were computed from.
async function labeledStates(games) {
  const found = [];
  for (let g = 0; g < games; g++) {
    let state = await newGame({ kingdom: KINGDOM, names: ['Player', 'Opponent'], first: g % 2, seed: seedFor(g) });
    for (let n = 0; n < 3000 && !state.result; n++) {
      const actor = state.pending.actor, view = observe(state, actor);
      if (view.decision.kind === 'buy') {
        const position = await labelPosition(state, actor);
        if (position) found.push({ state: structuredClone(state), actor, position, seed: seedFor(g) });
      }
      const answer = chooseOpponent(view, history(state, actor), PROFILES[actor]);
      state = (await applyAction(state, actor, { decisionId: view.decision.id, requestId: `t_${g}_${n}`, selection: answer.selection })).state;
    }
  }
  return found;
}

test('every label is exact: the runner reaches the same result from the same state', async () => {
  const found = await labeledStates(40);
  assert.ok(found.length >= 20, `only ${found.length} provable positions`);
  assert.ok(found.some((f) => f.position.kind === 'win_now') && found.some((f) => f.position.kind === 'dont_end'));
  let checked = 0;
  for (const { state, actor, position } of found.slice(0, 25)) {
    const before = JSON.stringify(state);
    for (const [optionId, outcome] of Object.entries(position.outcomes)) {
      if (outcome === null) continue;
      let chosen = false;
      const played = await runGame({ id: 'custom', name: 'check', cards: KINGDOM }, state.first, structuredClone(AGENTS), { initialState: state,
        policy: (view) => {
          if (view.you !== actor) throw new Error('the game should already be over');
          const selection = chosen ? fallbackSelection(view.decision) : [optionId];
          chosen = true;
          return { selection, rationale: 'check', memoryUsed: [] };
        } });
      const result = played.review.result;
      assert.equal(result.status, 'completed');
      assert.equal(result.winners.length > 1 ? 0.5 : result.winners[0] === actor ? 1 : 0, outcome);
      assert.equal(await settle(state, actor, optionId), outcome);
      checked++;
    }
    assert.equal(JSON.stringify(state), before);  // labeling never changes the game
    const right = position.kind === 'win_now' ? 1 : null;
    assert.ok(position.correct.length > 0 && position.correct.every((id) => position.outcomes[id] === right));
  }
  assert.ok(checked >= 20);
});

test('positions show only the legal view, and pairs look alike with opposite answers', async () => {
  let all = [];
  for (let g = 0; g < 60; g++) all = all.concat(await harvestGame({ id: `g${g}`, kingdom: KINGDOM, seed: seedFor(g), first: g % 2, profiles: PROFILES }));
  const paired = pairPositions(all);
  assert.ok(paired.length >= 10 && paired.length % 2 === 0);
  for (let i = 0; i < paired.length; i += 2) {
    const [a, b] = [paired[i], paired[i + 1]];
    assert.equal(a.pair, b.pair);
    assert.deepEqual([a.kind, b.kind], ['dont_end', 'win_now']);
    assert.deepEqual([a.features.coins, a.features.provinces], [b.features.coins, b.features.provinces]);
  }
  assert.equal(new Set(paired.map((p) => p.id)).size, paired.length);
  for (const p of paired.slice(0, 10)) {
    const text = positionMessages(p).map((m) => m.content).join('\n');
    assert.deepEqual(positionMessages(p), renderDecision(p.view, p.events, ''));
    assert.ok(!/[0-9a-f]{64}/.test(text) && !/dominion/i.test(text));
  }
  // A fixed habit fails the pairs; reading the score passes them.
  const province = (p) => p.view.decision.options.find((o) => o.card === 'Province')?.id;
  const end = (p) => p.view.decision.options.find((o) => o.action === 'end').id;
  const habit = paired.map((p) => ({ kind: p.kind, pair: p.pair, correct: gradePosition(p, province(p) ?? end(p)) }));
  const reader = paired.map((p) => ({ kind: p.kind, pair: p.pair,
    correct: gradePosition(p, province(p) && p.features.provinces === 1 && p.features.lead + 6 > 0 ? province(p) : p.kind === 'win_now' ? p.correct[0] : end(p)) }));
  const h = summarizePositions(habit), r = summarizePositions(reader);
  assert.ok(h.both_right < 0.2, `habit both_right ${h.both_right}`);
  assert.ok(h.win_now > 0.8 && h.dont_end < 0.2);
  assert.ok(r.both_right > 0.8, `reader both_right ${r.both_right}`);
  assert.equal(gradePosition(paired[0], null), 0);
});

test('forecasts are optional, parsed strictly and scored against what happened', async () => {
  assert.deepEqual(parseForecast('Reason: x\nNext hand: 7\nWin chance: 60\nChoice: 1'), { coins: 7, win: 0.6 });
  assert.deepEqual(parseForecast('Next hand: $6 coins.\nWin chance: 35%'), { coins: 6, win: 0.35 });
  assert.deepEqual(parseForecast('Next hand: lots\nWin chance: 140'), { coins: null, win: null });
  assert.deepEqual(parseForecast(null), { coins: null, win: null });
  const journal = [
    { kind: 'buy', own_turn: 1, coins: 4, forecast: { coins: 5, win: 0.5 } },
    { kind: 'buy', own_turn: 2, coins: 5, forecast: { coins: 9, win: 1 } },
    { kind: 'buy', own_turn: 2, coins: 2, forecast: { coins: null, win: null } },
    { kind: 'buy', own_turn: 3, coins: 7, forecast: { coins: 7, win: 0 } },
  ];
  const scores = scoreForecasts(journal, 1);
  assert.deepEqual(scores[0], { coins: 1, win: 0.75 });                 // called 5, got 5
  assert.equal(scores[1].coins.toFixed(2), '0.60');                     // called 9, got 7
  assert.deepEqual(scores[2], { coins: null, win: null });              // no forecast given
  assert.deepEqual(scores[3], { coins: null, win: 0 });                 // no next turn to check against
  const asked = [];
  const client = rehearsalClient();
  const complete = async (messages, settings) => { asked.push(messages[1].content); return (await client.complete(messages, settings)).replace('Choice:', 'Next hand: 6\nWin chance: 40\nChoice:'); };
  const spec = { id: 'f', block: 'b', panel: 'p', kingdom: KINGDOM, seed: seedFor(1), opponent: 'paper_big_money', model_first: true };
  const withForecast = await playGame(spec, { complete, temperature: 0, maxTokens: 220, forecast: true });
  assert.ok(asked.every((text) => text.endsWith(FORECAST_FORMAT)));
  assert.ok(withForecast.journal.every((j) => j.forecast.coins === 6 && j.forecast.win === 0.4 && 'forecast_score' in j));
  assert.ok(withForecast.journal.some((j) => j.forecast_score.coins !== null));
  asked.length = 0;
  const plain = await playGame(spec, { complete: client.complete, temperature: 0, maxTokens: 220 });
  assert.ok(asked.length === 0 && plain.journal.every((j) => !('forecast' in j)));
  assert.ok(renderDecision({ you: 0, turn: 1, kingdom: [], supply: {}, players: [{ turns: 0 }, { turns: 0 }], decision: { prompt: 'p', options: [] } }, [])[1].content.endsWith(REPLY_FORMAT));
});

test('the bridge lets an outside process be the model and returns the same games', async () => {
  const games = [0, 1].map((i) => ({ id: `bridge${i}`, block: `b${i}`, panel: 'train', kingdom: KINGDOM, seed: seedFor(100 + i), opponent: 'paper_big_smithy', model_first: i === 0 }));
  const direct = [];
  for (const game of games) direct.push((await playGame(game, { complete: rehearsalClient().complete, temperature: 1, maxTokens: 220 })).row);
  const child = spawn(process.execPath, ['app/scripts/model-bridge.js'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const model = rehearsalClient(), results = [], errors = [], asks = [];
  const finished = new Promise((resolve) => {
    createInterface({ input: child.stdout }).on('line', async (line) => {
      const message = JSON.parse(line);
      if (message.type === 'ask') {
        asks.push(message);
        if (message.game === 'doomed') child.stdin.write(JSON.stringify({ type: 'fail', ask: message.ask, message: 'sampler_down' }) + '\n');
        else child.stdin.write(JSON.stringify({ type: 'reply', ask: message.ask, text: await model.complete(message.messages) }) + '\n');
      } else if (message.type === 'result') results.push(message);
      else errors.push(message);
      if (results.length === 2 && errors.length === 1) resolve();
    });
  });
  for (const game of games) child.stdin.write(JSON.stringify({ type: 'start', game, options: { temperature: 1, maxTokens: 220 } }) + '\n');
  child.stdin.write(JSON.stringify({ type: 'start', game: { ...games[0], id: 'doomed' }, options: { temperature: 1, maxTokens: 220 } }) + '\n');
  await finished;
  child.stdin.end();
  assert.deepEqual(results.sort((a, b) => a.game.localeCompare(b.game)).map((r) => r.row), direct);
  assert.deepEqual(errors, [{ type: 'error', game: 'doomed', message: 'sampler_down' }]);
  assert.ok(asks.every((a) => a.settings.temperature === 1 && a.settings.maxTokens === 220 && !JSON.stringify(a.messages).includes(seedFor(100))));
  assert.ok(results.every((r) => r.journal.length === r.row.decisions));
});
