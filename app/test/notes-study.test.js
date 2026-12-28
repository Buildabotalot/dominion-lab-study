import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { runGame } from '../src/runner.js';
import { chooseOpponent } from '../src/opponents.js';
import { playGame, practiceLineage, practicePair, replayWriteups, evaluate, smokeReplyStats, testConditions, autopilot, MODEL_SEAT } from '../src/notes-study.js';
import { renderDecision, parseChoice, fallbackSelection, decksFrom, milestoneTurn, cleanNotebook, recapGame, recapFromSaved, buysByCoins,
  RULES, DECIDED_KINDS, notebookMessages } from '../src/notes-player.js';
import { chatClient } from '../src/tinker-chat.js';

const KINGDOM = ['Cellar', 'Market', 'Merchant', 'Militia', 'Mine', 'Moat', 'Remodel', 'Smithy', 'Village', 'Workshop'];
const SEED = 'c3'.repeat(32);
const spec = (extra = {}) => ({ id: 'g1', block: 'b1', panel: 'familiar', kingdom: KINGDOM, seed: SEED,
  opponent: 'paper_big_smithy', model_first: true, ...extra });
const config = { practice_temperature: 0.7, test_temperature: 0, decision_max_tokens: 220, notebook_max_tokens: 700,
  notebook_max_chars: 3200, notebook_max_words: 400, milestone_vp: 15, forfeit_after_invalid: 3,
  notes_snapshots: [0, 2], notes_lineages: 1, notes_games: 3 };
const isNotebookAsk = (messages) => messages[1].content.includes('Reply with the notebook text only.');

// A stand-in model that reads only the prompt text: Province, else Gold, else Silver, else end the buy.
function moneyReply(messages) {
  const options = [...messages[1].content.split('Options:\n')[1].matchAll(/^(\d+)\. (.+?)(?: \(cost \d+\))?$/gm)].map((m) => [Number(m[1]), m[2]]);
  for (const want of ['Province', 'Gold', 'Silver']) {
    const hit = options.find(([, name]) => name === want);
    if (hit) return `Reason: money first.\nChoice: ${hit[0]}`;
  }
  return `Reason: nothing worth buying.\nChoice: ${(options.find(([, name]) => name.startsWith('End')) ?? options[0])[0]}`;
}
const recorder = (reply = moneyReply) => {
  const calls = [];
  const complete = async (messages, settings) => { calls.push({ messages, settings }); return reply(messages, calls.length); };
  return { calls, complete };
};

test('a model seat adds nothing to the engine: same choices give the same game', async () => {
  const { complete } = recorder();
  const { row } = await playGame(spec(), { complete, temperature: 0, maxTokens: 220 });
  const reference = (view, events) => {
    if (view.you !== MODEL_SEAT) return chooseOpponent(view, events, { family: 'paper_big_smithy' });
    const d = view.decision;
    if (!DECIDED_KINDS.includes(d.kind)) return autopilot(view, events);
    const pick = ['Province', 'Gold', 'Silver'].map((c) => d.options.find((o) => o.card === c)).find(Boolean)
      ?? d.options.find((o) => o.action === 'end') ?? d.options[0];
    return { selection: [pick.id], rationale: 'reference', memoryUsed: [] };
  };
  const direct = await runGame({ id: 'custom', name: 'Study kingdom', cards: KINGDOM }, MODEL_SEAT,
    [{ name: 'Player', style: 'money', memory: {} }, { name: 'Opponent', style: 'money', memory: {} }], { seed: SEED, policy: reference });
  const result = direct.review.result;
  assert.equal(row.status, 'completed');
  assert.deepEqual([row.vp_own, row.vp_opponent], result.scores);
  assert.deepEqual([row.turns_own, row.turns_opponent], result.turns);
  assert.equal(row.points, result.winners.length > 1 ? 0.5 : result.winners[0] === MODEL_SEAT ? 1 : 0);
  assert.equal(row.invalid, 0);
  assert.ok(row.decisions >= 10);
});

test('prompts carry only the legal view, the notebook and the frozen settings', async () => {
  const { calls, complete } = recorder();
  await playGame(spec(), { complete, notebook: 'XYZZY my own note', temperature: 0, maxTokens: 220 });
  assert.ok(calls.length > 0);
  for (const { messages, settings } of calls) {
    const text = messages.map((m) => m.content).join('\n');
    assert.equal(messages[0].content, RULES);
    assert.ok(messages[1].content.includes('XYZZY my own note'));
    assert.ok(!text.includes(SEED));
    assert.ok(!/dominion/i.test(text));
    assert.deepEqual(settings, { temperature: 0, maxTokens: 220 });
  }
  const fresh = recorder();
  await playGame(spec(), { complete: fresh.complete, temperature: 0, maxTokens: 220 });
  // The only difference between a fresh and an experienced prompt is the notebook block.
  assert.equal(fresh.calls[0].messages[1].content.replace('(empty)', 'XYZZY my own note'), calls[0].messages[1].content);
});

test('seat order follows the schedule and both seats play the same deal', async () => {
  const first = await playGame(spec({ model_first: true }), { complete: recorder().complete, temperature: 0, maxTokens: 220 });
  const second = await playGame(spec({ model_first: false }), { complete: recorder().complete, temperature: 0, maxTokens: 220 });
  assert.equal(first.review.first, MODEL_SEAT);
  assert.equal(second.review.first, 1 - MODEL_SEAT);
  assert.deepEqual(first.review.kingdom.cards, second.review.kingdom.cards);
});

test('unusable replies are retried once, then the fallback plays and the game is a forfeit', async () => {
  const junk = recorder(() => 'I would like the shiny one.');
  const { row, journal } = await playGame(spec(), { complete: junk.complete, temperature: 0, maxTokens: 220 });
  assert.equal(row.status, 'completed');
  assert.equal(row.invalid, row.decisions);
  assert.equal(row.forfeit, true);
  assert.equal(junk.calls.length, 2 * row.decisions);
  assert.ok(journal.every((j) => j.retried && !j.valid));
  const recovering = recorder((messages) => (messages.length === 2 ? 'hmm' : moneyReply(messages)));
  const fixed = await playGame(spec(), { complete: recovering.complete, temperature: 0, maxTokens: 220 });
  assert.equal(fixed.row.invalid, 0);
  assert.equal(fixed.row.forfeit, false);
  assert.ok(fixed.journal.every((j) => j.retried && j.valid && j.first_rejected_reply === 'hmm'));
  assert.equal(fixed.row.retried_decisions, fixed.row.decisions);
  const recovered = smokeReplyStats([{ id: 'practice', journal: fixed.journal }]);
  assert.equal(recovered.counts.invalid_reply_rate, 0.5);
  assert.equal(recovered.counts.recovered_on_retry, fixed.row.decisions);
  const combined = smokeReplyStats([{ id: 'test', journal }, { id: 'practice', journal: fixed.journal }]);
  assert.equal(combined.counts.fallback_decisions, row.decisions);
  assert.equal(combined.counts.decision_replies, junk.calls.length + recovering.calls.length);
  assert.equal(combined.counts.invalid_replies, junk.calls.length + fixed.row.decisions);
  assert.deepEqual(combined.examples.map((e) => [e.attempt, e.reply]), [
    [1, 'I would like the shiny one.'], [2, 'I would like the shiny one.'], [1, 'I would like the shiny one.'],
  ]);
  assert.ok(!JSON.stringify(combined.counts).includes('shiny'));
  assert.throws(() => smokeReplyStats([]), /no decision replies/);
});

test('a provider failure rejects the game instead of scoring a partial board', async () => {
  let n = 0;
  const complete = async (messages) => { if (++n === 3) throw new Error('provider_503'); return moneyReply(messages); };
  await assert.rejects(playGame(spec(), { complete, temperature: 0, maxTokens: 220 }), /provider_503/);
});

test('reply parsing and the fallback', () => {
  const decision = { min: 1, options: [{ id: 'c0', card: 'Silver' }, { id: 'c1', card: 'Gold' }, { id: 'c2', label: 'End buys', action: 'end' }] };
  assert.equal(parseChoice('Reason: x\nChoice: 1', decision), 'c1');
  assert.equal(parseChoice('Reason: x\nchoice: 01.', decision), 'c1');
  assert.equal(parseChoice('Choice: 0\nwait\nChoice: 2', decision), 'c2');
  for (const bad of ['Choice: 3', 'Choice: one', 'I pick 1', 'Choice: 1 or 2', '', null]) assert.equal(parseChoice(bad, decision), null);
  assert.deepEqual(fallbackSelection(decision), ['c2']);
  assert.deepEqual(fallbackSelection({ min: 1, options: [{ id: 'g0', card: 'Silver' }, { id: 'g1', card: 'Cellar' }] }), ['g0']);
});

test('deck counts and the speed milestone come from public events', () => {
  const events = [
    { kind: 'gain', player: 0, card: 'Province', turn: 1 }, { kind: 'turn_end', player: 0, completedTurns: 1 },
    { kind: 'gain', player: 1, card: 'Silver', turn: 2 }, { kind: 'turn_end', player: 1, completedTurns: 1 },
    { kind: 'trash', player: 0, card: 'Estate', turn: 3 }, { kind: 'gain', player: 0, card: 'Province', turn: 3 },
    { kind: 'gain', player: 0, card: 'Curse', turn: 3 }, { kind: 'turn_end', player: 0, completedTurns: 2 },
    { kind: 'gain', player: 0, card: 'Duchy', turn: 5 },
  ];
  assert.deepEqual(decksFrom(events), [{ Copper: 7, Estate: 2, Province: 2, Curse: 1, Duchy: 1 }, { Copper: 7, Estate: 3, Silver: 1 }]);
  assert.equal(milestoneTurn(events, 0, 9), 1);    // 3 Estates + Province
  assert.equal(milestoneTurn(events, 0, 14), 2);   // second Province, before the Curse lands
  assert.equal(milestoneTurn(events, 0, 16), 3);   // the Duchy on its third turn
  assert.equal(milestoneTurn(events, 0, 40), null);
  assert.equal(milestoneTurn(events, 1, 4), null);
});

test('notebooks are size-limited and the recap is factual', async () => {
  assert.deepEqual(cleanNotebook('  abc  ', 10), { text: 'abc', truncated: false });
  assert.deepEqual(cleanNotebook('x'.repeat(12), 10), { text: 'x'.repeat(10), truncated: true });
  const { review, row } = await playGame(spec(), { complete: recorder().complete, temperature: 0, maxTokens: 220 });
  const recap = recapGame(review, MODEL_SEAT);
  assert.ok(recap.includes(row.points === 1 ? 'You won.' : row.points === 0 ? 'You lost.' : 'The game was a tie.'));
  assert.ok(recap.includes(`you ${row.vp_own}, opponent ${row.vp_opponent}`));
  assert.ok(recap.includes('Cards you gained, in order: turn'));
  assert.ok(!recap.includes(SEED) && !/draws/.test(recap));
});

function memoryStore() {
  const state = new Map(), snapshots = new Map(), records = [];
  return { snapshots, records,
    progress: async (lineage) => state.get(lineage) ?? null,
    record: async (lineage, done, entry) => { records.push({ lineage, done, ...entry }); state.set(lineage, { done, notebook: entry.notebook }); },
    snapshot: async (lineage, done, notebook) => { snapshots.set(`${lineage}-n${done}`, notebook); } };
}

test('blank practice notebooks fail before any empty checkpoint can be saved', async () => {
  for (const blankWrite of [0, 1]) {
    const store = memoryStore(), notebooks = [];
    let writes = 0;
    const complete = async (messages) => isNotebookAsk(messages)
      ? (writes++ === blankWrite ? ' \t\n' : 'good note') : moneyReply(messages);
    await assert.rejects(practiceLineage({ lineage: 0, games: [spec()], complete, config, store,
      onNotebook: (note) => notebooks.push(note) }), /empty_notebook/);
    assert.deepEqual(store.records.map((r) => r.notebook), blankWrite ? ['good note'] : []);
    assert.equal(notebooks.at(-1).word_count, 0);
    assert.equal(notebooks.at(-1).after_game, blankWrite);
    assert.equal((await store.progress(0))?.done ?? null, blankWrite ? 0 : null);
  }
});

test('smoke reports notebook health and every decision finish reason through the CLI', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'notes-smoke-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const games = Array.from({ length: 6 }, (_, i) => spec({ id: 'game-' + i }));
  const schedule = path.join(dir, 'schedule.json'), stub = path.join(dir, 'provider.mjs');
  await writeFile(schedule, JSON.stringify({ practice: { 0: games.slice(0, 2) }, tests: { familiar: games, new_combos: [], new_cards: [] } }));
  const frozenEffort = JSON.parse(await readFile('research/hillclimb/protocol.json', 'utf8')).practice.extra_body.reasoning_effort;
  await writeFile(stub, `
    let notes = 0, rejectFirst = true;
    globalThis.fetch = async (_, {body}) => {
      const req = JSON.parse(body);
      if (req.reasoning_effort !== ${JSON.stringify(frozenEffort)} || req.extra_body || !req.model.endsWith(':free')) throw Error('wire settings');
      const notebook = req.messages[1].content.includes('Reply with the notebook text only.');
      let content = 'Choice: 1', finish_reason = 'stop';
      if (notebook) {
        const index = notes++;
        content = 'one two';
        if (process.env.FIXTURE === 'blank' && index === 0) content = null;
        if (process.env.FIXTURE === 'rewrite' && index === 1) content = '   ';
        if (process.env.FIXTURE === 'truncated' && index === 1) finish_reason = 'length';
        if (process.env.FIXTURE === 'truncated' && index === 2) content = 'z'.repeat(3201);
      } else if (rejectFirst) { rejectFirst = false; content = ''; finish_reason = 'length'; }
      return Response.json({ choices: [{message: {content}, finish_reason}] });
    };`);
  for (const fixture of ['blank', 'rewrite', 'truncated', 'good']) {
    const out = path.join(dir, fixture);
    const run = () => execFileSync(process.execPath, ['--import', stub, 'app/scripts/notes-study.js', 'smoke', '--live', '--schedule', schedule, '--out', out],
      { env: { ...process.env, TINKER_API_KEY: 'fixture', NOTES_STUDY_REHEARSAL: '0', FIXTURE: fixture }, timeout: 30000 });
    run();
    const reportFile = path.join(out, 'smoke.json');
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    assert.equal(report.status, fixture === 'good' ? 'ok' : 'review_required');
    assert.deepEqual(report.notebooks.map((note) => note.word_count), { blank: [0], rewrite: [2, 0], truncated: [2, 2, 1], good: [2, 2, 2] }[fixture]);
    assert.deepEqual(report.notebooks.map((note) => note.after_game), report.notebooks.map((_, i) => i));
    assert.deepEqual(report.notebooks.filter((note) => note.truncated).map((note) => note.finish_reason), fixture === 'truncated' ? ['length', 'stop'] : []);
    const reasons = report.finish_reason_counts;
    assert.equal(Object.values(reasons).reduce((a, b) => a + b, 0), report.decision_replies);
    assert.equal(reasons.length, fixture === 'blank' ? 0 : 1);
    assert.equal(reasons.stop, report.decisions);
    assert.equal(report.invalid_replies, reasons.length);
    if (fixture === 'blank' || fixture === 'rewrite') {
      assert.equal(report.projected_hours, null);
      assert.deepEqual(report.games_played, { practice: fixture === 'blank' ? 0 : 1, tests: 0 });
      if (fixture === 'blank') assert.equal(report.invalid_reply_rate, null);
    }
    if (fixture === 'good') {
      run();
      assert.deepEqual(JSON.parse(await readFile(reportFile, 'utf8')), report);
      await rm(reportFile); // Simulate an interruption after saving all games but before publishing timings.
      run();
      const resumed = JSON.parse(await readFile(reportFile, 'utf8'));
      assert.deepEqual(resumed.notebooks, report.notebooks);
      assert.deepEqual(resumed.finish_reason_counts, reasons);
      assert.equal(resumed.status, 'review_required');
      assert.equal(resumed.projected_hours, null);
    }
  }
});

test('practice rewrites the notebook after every game, snapshots it, and resumes', async () => {
  const games = [0, 1, 2].map((i) => spec({ id: `p${i}`, seed: `${i}a`.repeat(32) }));
  let notes = 0;
  const { calls, complete } = recorder((messages) => (isNotebookAsk(messages) ? `NOTE ${notes++}` : moneyReply(messages)));
  const store = memoryStore();
  let stopAfter = 1;
  const first = await practiceLineage({ lineage: 0, games, complete, config, store, deadline: () => store.records.length > stopAfter });
  assert.deepEqual(first, { done: 1, finished: false });
  const resumed = await practiceLineage({ lineage: 0, games, complete, config, store });
  assert.deepEqual(resumed, { done: 3, finished: true });
  assert.equal(notes, 4);                                    // one starting notebook, then one rewrite per game
  assert.deepEqual([...store.snapshots], [['0-n0', 'NOTE 0'], ['0-n2', 'NOTE 2']]);
  assert.deepEqual(store.records.map((r) => r.done), [0, 1, 2, 3]);
  const decisionNotes = calls.filter((c) => !isNotebookAsk(c.messages)).map((c) => c.messages[1].content.match(/NOTE \d/)[0]);
  assert.deepEqual([...new Set(decisionNotes)], ['NOTE 0', 'NOTE 1', 'NOTE 2']);  // each game used the notebook written before it
  assert.ok(calls.filter((c) => !isNotebookAsk(c.messages)).every((c) => c.settings.temperature === 0.7));
});

test('tests use a frozen notebook, skip finished games and stop at the deadline', async () => {
  const games = ['a', 'b', 'c', 'd'].map((id, i) => spec({ id, seed: `${i}b`.repeat(32) }));
  const { calls, complete } = recorder();
  const rows = [];
  const result = await evaluate({ games, complete, notebook: 'FROZEN', config, done: new Set(['a']), concurrency: 2,
    onRow: async (row) => { rows.push(row.id); } });
  assert.deepEqual(result, { played: 3, remaining: 0 });
  assert.deepEqual(rows.sort(), ['b', 'c', 'd']);
  assert.ok(calls.every((c) => !isNotebookAsk(c.messages) && c.messages[1].content.includes('FROZEN') && c.settings.temperature === 0));
  const stopped = await evaluate({ games, complete, notebook: '', config, onRow: async () => {}, deadline: () => true });
  assert.deepEqual(stopped, { played: 0, remaining: 4 });
});

test('test conditions: fresh, then every lineage at each snapshot', () => {
  const panels = { familiar: [], new_combos: [], new_cards: [] };
  const conditions = testConditions({ notes_lineages: 3, notes_snapshots: [0, 10, 25, 50] }, panels);
  assert.equal(conditions.length, 13);
  assert.deepEqual(conditions[0], { name: 'empty', lineage: null, snapshot: null, panels: ['familiar', 'new_combos', 'new_cards'] });
  assert.deepEqual(conditions.find((c) => c.name === 'n10').panels, ['familiar']);
  assert.deepEqual(conditions.find((c) => c.name === 'n50' && c.lineage === 2).panels, ['familiar', 'new_combos', 'new_cards']);
});

test('the Tinker client only uses free model IDs, retries, and never leaks the key', async () => {
  const base = { key: 'test-key-not-real', baseUrl: 'https://example.test/v1', sleep: async () => {} };
  assert.throws(() => chatClient({ ...base, model: 'thinkingmachines/Inkling-2-Mini' }), /paid_model_refused/);
  assert.throws(() => chatClient({ ...base, key: '', model: 'm:free' }), /missing_tinker_key/);
  const seen = [];
  const replies = [{ status: 429, ok: false }, { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: 'Choice: 1' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } }) }];
  const client = chatClient({ ...base, model: 'm:free', extraBody: { x: 1, reasoning_effort: 'low' }, fetchImpl: async (url, init) => { seen.push({ url, init }); return replies.shift(); } });
  assert.equal(await client.complete([{ role: 'user', content: 'hi' }], { temperature: 0, maxTokens: 5 }), 'Choice: 1');
  assert.deepEqual(client.usage, { requests: 1, retries: 1, prompt_tokens: 10, completion_tokens: 3 });
  assert.equal(seen[0].url, 'https://example.test/v1/chat/completions');
  assert.deepEqual(JSON.parse(seen[0].init.body), { x: 1, model: 'm:free', messages: [{ role: 'user', content: 'hi' }], temperature: 0, max_completion_tokens: 5, reasoning_effort: 'low' });
  const denied = chatClient({ ...base, model: 'm:free', fetchImpl: async () => ({ status: 401, ok: false }) });
  await assert.rejects(denied.complete([], { temperature: 0, maxTokens: 5 }), (error) => error.message === 'provider_401' && !error.message.includes(base.key));
  const broken = chatClient({ ...base, model: 'm:free', maxAttempts: 2, fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ choices: [] }) }) });
  await assert.rejects(broken.complete([], { temperature: 0, maxTokens: 5 }), /provider_bad_response_no_choice/);
  const down = chatClient({ ...base, model: 'm:free', maxAttempts: 2, fetchImpl: async () => { throw new Error('socket hang up test-key-not-real'); } });
  await assert.rejects(down.complete([], { temperature: 0, maxTokens: 5 }), (error) => error.message === 'provider_unreachable');
});

test('opening notebook diagnostic makes one practice request and prints only response measurements', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'notebook-diagnostic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = JSON.parse(await readFile('research/hillclimb/protocol.json', 'utf8')).practice;
  const requestFile = path.join(dir, 'request.jsonl'), stub = path.join(dir, 'provider.mjs');
  await writeFile(stub, `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (url, init) => {
      appendFileSync(process.env.REQUEST_FILE, JSON.stringify([url, init.redirect, JSON.parse(init.body)]) + '\\n');
      if (process.env.CASE === '503') return new Response('body-canary', {status: 503});
      const hidden = process.env.CASE === 'length';
      return Response.json({choices: [{finish_reason: hidden ? 'length' : 'stop',
        message: {content: hidden ? null : 'visible-canary', reasoning_content: hidden ? 'private-canary' : ''}}],
        usage: {prompt_tokens: 247, completion_tokens: hidden ? 700 : 8}});
    };
  `);
  for (const scenario of ['length', 'stop', '503']) {
    await writeFile(requestFile, '');
    const run = spawnSync(process.execPath, ['--import', stub, 'app/scripts/notebook-diagnostic.js', '--live'], {
      encoding: 'utf8', timeout: 8000, env: { ...process.env, TINKER_API_KEY: 'fixture-canary', NOTES_STUDY_REHEARSAL: '0', CASE: scenario, REQUEST_FILE: requestFile },
    });
    const sent = (await readFile(requestFile, 'utf8')).trim().split('\n').map((v) => JSON.parse(v));
    assert.deepEqual(sent, [[config.api_base + '/chat/completions', 'error', { ...config.extra_body, model: config.model,
      messages: notebookMessages('', null, config.notebook_max_words), temperature: config.practice_temperature,
      max_completion_tokens: config.notebook_max_tokens }]]);
    assert.doesNotMatch(run.stdout + run.stderr, /canary|Reply with the notebook text/);
    if (scenario === '503') { assert.equal(run.status, 1); assert.match(run.stderr, /provider_503/); continue; }
    assert.equal(run.status, 0);
    const hidden = scenario === 'length';
    assert.deepEqual(JSON.parse(run.stdout), { model: config.model, temperature: config.practice_temperature,
      reasoning_effort: config.extra_body.reasoning_effort, max_completion_tokens: config.notebook_max_tokens, requests: 1, retries: 0,
      prompt_tokens: 247, completion_tokens: hidden ? 700 : 8, finish_reason: scenario, visible_characters: hidden ? 0 : 14,
      visible_words: hidden ? 0 : 1, reasoning_content_populated: hidden });
  }
});

test('Tinker exposes visible text parts and counts a completed empty reply as one model response', async () => {
  const completions = [
    { message: { content: [{ type: 'text', text: 'Choice: ' }, { type: 'text', text: '1' }], reasoning_content: 'private' } },
    { message: { content: null, reasoning_content: 'Choice: 2' }, finish_reason: 'length' },
    { message: { reasoning_content: 'Choice: 2' } },
  ];
  const client = chatClient({ model: 'm:free', key: 'fixture', baseUrl: 'https://example.test', maxAttempts: 1,
    fetchImpl: async () => Response.json({ choices: [completions.shift()] }) });
  const ask = () => client.complete([], { temperature: 0, maxTokens: 5 });
  assert.equal(await ask(), 'Choice: 1');
  assert.equal(await ask(), '');
  await assert.rejects(ask(), /provider_bad_response_message/);
  assert.equal(client.usage.requests, 2);
  assert.equal(client.usage.retries, 0);
  const html = chatClient({ model: 'm:free', key: 'fixture', baseUrl: 'https://example.test', maxAttempts: 1,
    fetchImpl: async () => new Response('<html>private error text</html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }) });
  await assert.rejects(html.complete([], { temperature: 0, maxTokens: 5 }), { message: 'provider_bad_response_html' });
});

test('a rendered decision lists every legal option once, in order', async () => {
  const { calls, complete } = recorder();
  await playGame(spec(), { complete, temperature: 0, maxTokens: 220 });
  const text = calls[0].messages[1].content;
  const numbers = [...text.split('Options:\n')[1].matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepEqual(numbers, numbers.map((_, i) => i));
  assert.ok(text.includes('Kingdom cards in this game:') && text.includes('- Smithy (cost 4, Action): Draw three more cards.'));
  assert.ok(text.includes('Your whole deck: Copper 7, Estate 3'));
  assert.equal(renderDecision({ you: 0, turn: 1, kingdom: [], supply: {}, players: [{ turns: 0 }, { turns: 0 }],
    decision: { prompt: 'p', options: [] } }, []).length, 2);
});

test('two copies of the model can play each other, each holding its own notebook', async () => {
  const { calls, complete } = recorder();
  const game = await playGame(spec({ opponent: 'model' }), { complete, notebook: 'AAA note', opponentNotebook: 'BBB note', temperature: 0, maxTokens: 220 });
  const mine = calls.filter((c) => c.messages[1].content.includes('AAA note')), theirs = calls.filter((c) => c.messages[1].content.includes('BBB note'));
  assert.equal(mine.length + theirs.length, calls.length);         // every prompt holds exactly one of the two notebooks
  assert.ok(mine.length >= 10 && theirs.length >= 10);
  assert.deepEqual([game.journal.length, game.opponent.journal.length], [mine.length, theirs.length]);
  const a = game.row, b = game.opponent.row;
  assert.equal(a.opponent, 'model');
  assert.equal(a.points + b.points, 1);
  assert.deepEqual([a.vp_own, a.turns_own, a.model_first], [b.vp_opponent, b.turns_opponent, !b.model_first]);
  assert.deepEqual([a.decisions, b.decisions], [mine.length, theirs.length]);
  assert.ok(game.journal.every((entry) => typeof entry.picked === 'string'));   // the chosen card is saved by name
  const againstBot = await playGame(spec(), { complete: recorder().complete, temperature: 0, maxTokens: 220 });
  assert.equal(againstBot.opponent, undefined);
});

function pairStore() {
  const state = new Map(), records = [];
  return { records, progress: async (pair) => state.get(pair) ?? null,
    record: async (pair, done, entry) => { records.push({ pair, done, ...entry }); state.set(pair, { done, notebooks: entry.notebooks }); } };
}

test('a pair practices against each other and each agent rewrites its own notebook from its own record', async () => {
  const games = [0, 1, 2].map((i) => spec({ id: `p${i}`, seed: `${i}a`.repeat(32), model_first: i !== 1 }));
  let notes = 0;
  const { calls, complete } = recorder((messages) => (isNotebookAsk(messages) ? `NOTE ${notes++}` : moneyReply(messages)));
  const store = pairStore();
  const first = await practicePair({ pair: 0, games, complete, config, store, deadline: () => store.records.length > 1 });
  assert.deepEqual(first, { done: 1, finished: false });
  assert.deepEqual(await practicePair({ pair: 0, games, complete, config, store }), { done: 3, finished: true });
  assert.equal(notes, 8);                                    // two starting notebooks, then two rewrites per game
  assert.deepEqual(store.records.map((r) => r.done), [0, 1, 2, 3]);
  assert.deepEqual(store.records.map((r) => r.notebooks), [['NOTE 0', 'NOTE 1'], ['NOTE 2', 'NOTE 3'], ['NOTE 4', 'NOTE 5'], ['NOTE 6', 'NOTE 7']]);
  assert.equal(store.records[0].rows, null);
  for (const record of store.records.slice(1)) {
    assert.equal(record.rows[0].points + record.rows[1].points, 1);
    assert.equal(record.rows[0].opponent, 'model');
    assert.notEqual(record.rows[0].model_first, record.rows[1].model_first);
    assert.ok(record.journals[0].length >= 10 && record.journals[1].length >= 10);
  }
  // Each game is played with the notebooks written before it, one per agent.
  const decisionNotes = calls.filter((c) => !isNotebookAsk(c.messages)).map((c) => c.messages[1].content.match(/NOTE \d/)[0]);
  assert.deepEqual([...new Set(decisionNotes)].sort(), ['NOTE 0', 'NOTE 1', 'NOTE 2', 'NOTE 3', 'NOTE 4', 'NOTE 5']);
  // Each agent rewrites from its own notebook and its own side of the game. Agent a went first in the first game.
  const rewrites = calls.filter((c) => isNotebookAsk(c.messages) && c.messages[1].content.includes('Your notebook before this game')).map((c) => c.messages[1].content);
  assert.equal(rewrites.length, 6);
  assert.ok(rewrites[0].includes('NOTE 0') && rewrites[0].includes('You played first.'));
  assert.ok(rewrites[1].includes('NOTE 1') && rewrites[1].includes('You played second.'));
  assert.ok(rewrites[2].includes('NOTE 2') && rewrites[2].includes('You played second.'));
  assert.ok(calls.filter((c) => !isNotebookAsk(c.messages)).every((c) => c.settings.temperature === 0.7));
  const blank = recorder((messages) => (isNotebookAsk(messages) ? ' ' : moneyReply(messages)));
  await assert.rejects(practicePair({ pair: 1, games, complete: blank.complete, config, store: pairStore() }), /empty_notebook/);
});

test('tests can give each game its own frozen notebook', async () => {
  const games = ['a', 'b'].map((id, i) => spec({ id, seed: `${i}d`.repeat(32) }));
  const { calls, complete } = recorder();
  const seen = [];
  await evaluate({ games, complete, notebook: (game) => `NOTE for ${game.id}`, config, concurrency: 1,
    onRow: async (row, journal, game) => { seen.push([row.id, game.id, journal.length]); } });
  assert.deepEqual(seen.map(([row, game]) => [row, game]), [['a', 'a'], ['b', 'b']]);
  const used = calls.map((c) => c.messages[1].content.match(/NOTE for \w/)[0]);
  assert.deepEqual([used.slice(0, seen[0][2]), used.slice(seen[0][2])].map((part) => [...new Set(part)]), [['NOTE for a'], ['NOTE for b']]);
});

test('the pairs smoke plays one practice game and one block of each test through the CLI', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pairs-smoke-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const protocol = JSON.parse(await readFile('research/hillclimb/protocol.json', 'utf8')).practice;
  const familiar = [0, 1].flatMap((deal) => protocol.bots.flatMap((bot) => [true, false].map((first) =>
    spec({ id: `familiar:0:${deal}:${bot}:${first ? 'first' : 'second'}`, block: `familiar:0:${deal}`, opponent: bot, model_first: first, seed: `${deal}e`.repeat(32) }))));
  const schedule = path.join(dir, 'schedule.json'), out = path.join(dir, 'out');
  await writeFile(schedule, JSON.stringify({ practice: { 0: [spec({ id: 'practice:0:0' })], 1: [spec({ id: 'practice:1:0' })] }, tests: { familiar, new_combos: [], new_cards: [] } }));
  execFileSync(process.execPath, ['app/scripts/notes-study.js', 'pairs-smoke', '--schedule', schedule, '--out', out],
    { env: { ...process.env, NOTES_STUDY_REHEARSAL: '1', NOTES_AT_ONCE: '' }, timeout: 60000 });
  const report = JSON.parse(await readFile(path.join(out, 'smoke.json'), 'utf8'));
  assert.equal(report.status, 'ok');
  assert.deepEqual(report.games_played, { practice: 1, tests: 8 });
  // The fixture has two deals, fewer than the study's test blocks, so every arm would play all of them.
  assert.deepEqual(report.study_games, { practice: protocol.notes_lineages * protocol.notes_games,
    tests: (2 * protocol.notes_lineages + 1) * (familiar.length + familiar.length / protocol.bots.length) });
  assert.ok(report.projected_hours > 0);
  assert.deepEqual(Object.values(report.own_turns_per_game).map((turns) => turns.length), [2, 2, 6]);
  assert.ok(Object.values(report.own_turns_per_game).flat().every((turns) => turns > 5));
  const lines = async (name) => (await readFile(path.join(out, name), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const tests = await lines('tests.jsonl'), practice = await lines('practice.jsonl');
  assert.deepEqual([...new Set(tests.map((row) => row.condition))], ['n0']);
  assert.deepEqual([tests.filter((row) => row.opponent === 'model').length, tests.filter((row) => row.opponent !== 'model').length], [2, 6]);
  assert.ok(tests.every((row) => row.block === 'familiar:0:0' && row.lineage === 0));
  assert.deepEqual(practice.map((row) => [row.pair, row.agent, row.game, row.opponent]), [[0, 'a', 1, 'model'], [0, 'b', 1, 'model']]);
  for (const file of ['0-n0.txt', '0-n1.txt', '0-b-n0.txt', '0-b-n1.txt']) assert.ok((await readFile(path.join(out, 'notebooks', file), 'utf8')).startsWith('Rehearsal notebook'));
  assert.equal((await lines('journals.jsonl')).length, 10);   // both agents' practice game and eight test games
});

test('a teacher keeps one fixed notebook while the learner rewrites its own', async () => {
  const games = [0, 1].map((i) => spec({ id: `t${i}`, seed: `${i}b`.repeat(32) }));
  let notes = 0;
  const { calls, complete } = recorder((messages) => (isNotebookAsk(messages) ? `NOTE ${notes++}` : moneyReply(messages)));
  const store = pairStore();
  assert.deepEqual(await practicePair({ pair: 0, games, complete, config, store, teacher: 'TEACHER RULES' }), { done: 2, finished: true });
  assert.equal(notes, 3);                                    // the learner's starting notebook and one rewrite per game
  assert.deepEqual(store.records.map((r) => r.notebooks), [['NOTE 0', 'TEACHER RULES'], ['NOTE 1', 'TEACHER RULES'], ['NOTE 2', 'TEACHER RULES']]);
  const decisions = calls.filter((c) => !isNotebookAsk(c.messages)).map((c) => c.messages[1].content);
  assert.ok(decisions.some((text) => text.includes('TEACHER RULES')) && decisions.some((text) => text.includes('NOTE 0')));
  assert.ok(calls.filter((c) => isNotebookAsk(c.messages)).every((c) => !c.messages[1].content.includes('TEACHER RULES')));   // the teacher's notebook is never shown to the learner
});

test('the follow-up stages run through the CLI: the expert notebook, a teacher, a pairs study that plays on, new kingdoms and a write-up replay', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'follow-up-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const protocol = JSON.parse(await readFile('research/hillclimb/protocol.json', 'utf8')).practice;
  const familiar = [0, 1].flatMap((deal) => protocol.bots.flatMap((bot) => [true, false].map((first) =>
    spec({ id: `familiar:0:${deal}:${bot}:${first ? 'first' : 'second'}`, block: `familiar:0:${deal}`, opponent: bot, model_first: first, seed: `${deal}e`.repeat(32) }))));
  const deals = (pair, from, to) => Array.from({ length: to - from }, (_, i) => spec({ id: `practice:${pair}:${from + i}`, seed: `${(pair * 7 + from + i) % 10}f`.repeat(32), model_first: (from + i) % 2 === 0 }));
  const pairs = Array.from({ length: protocol.notes_lineages }, (_, pair) => pair);
  // Two new kingdoms a panel: the practice kingdom with two of its cards swapped out.
  const moved = (panel, cards) => [0, 1].flatMap((k) => protocol.bots.flatMap((bot) => [true, false].map((first) =>
    spec({ id: `${panel}:${k}:0:${bot}:${first ? 'first' : 'second'}`, block: `${panel}:${k}:0`, panel, kingdom: [...KINGDOM.slice(k, k + 8), ...cards], opponent: bot, model_first: first, seed: `${k}a`.repeat(32) }))));
  const schedule = path.join(dir, 'schedule.json');
  await writeFile(schedule, JSON.stringify({ practice: Object.fromEntries(pairs.map((pair) => [pair, deals(pair, 0, protocol.notes_games)])),
    practice_more: Object.fromEntries(pairs.map((pair) => [pair, deals(pair, protocol.notes_games, protocol.pairs.longer_games)])),
    tests: { familiar, new_combos: moved('new_combos', ['Chapel', 'Witch']), new_cards: moved('new_cards', ['Festival', 'Laboratory']) } }));
  const run = (stage, out) => execFileSync(process.execPath, ['app/scripts/notes-study.js', stage, '--schedule', schedule, '--out', path.join(dir, out)],
    { env: { ...process.env, NOTES_STUDY_REHEARSAL: '1', NOTES_AT_ONCE: '' }, timeout: 300000, stdio: 'pipe' });
  const lines = async (out, name) => (await readFile(path.join(dir, out, name), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const count = (rows, condition) => rows.filter((row) => row.condition === condition).length;
  const perArm = familiar.length + familiar.length / protocol.bots.length;   // every bot game, and both seats of each deal against a copy

  run('expert', 'expert');
  const expertRows = await lines('expert', 'tests.jsonl');
  assert.deepEqual([count(expertRows, 'empty'), count(expertRows, 'expert'), expertRows.length], [perArm, perArm, 2 * perArm]);
  assert.ok(expertRows.every((row) => row.lineage === null && row.status === 'completed'));

  run('pairs-teacher', 'teacher');
  const expertText = (await readFile(protocol.pairs.expert_notebook, 'utf8')).trim();
  assert.equal(await readFile(path.join(dir, 'teacher', 'notebooks', `0-b-n${protocol.notes_games}.txt`), 'utf8'), expertText);
  assert.ok((await readFile(path.join(dir, 'teacher', 'notebooks', `0-n${protocol.notes_games}.txt`), 'utf8')).startsWith('Rehearsal notebook'));
  const teacherRows = await lines('teacher', 'tests.jsonl');
  assert.deepEqual([count(teacherRows, 'empty'), count(teacherRows, 'n0'), count(teacherRows, `n${protocol.notes_games}`)], [perArm, pairs.length * perArm, pairs.length * perArm]);

  // The longer stage refuses to start without a finished pairs study, then continues one from its saved files.
  assert.throws(() => run('pairs-longer', 'nothing'), /finished pairs study/);
  run('pairs', 'longer');
  const before = { tests: (await lines('longer', 'tests.jsonl')).length, practice: (await lines('longer', 'practice.jsonl')).length };
  assert.deepEqual(before, { tests: (2 * pairs.length + 1) * perArm, practice: 2 * pairs.length * protocol.notes_games });
  await rm(path.join(dir, 'longer', 'provenance.json'));
  run('pairs-longer', 'longer');
  const longerRows = await lines('longer', 'tests.jsonl'), practice = await lines('longer', 'practice.jsonl');
  assert.equal(longerRows.length, before.tests + pairs.length * perArm);
  assert.equal(count(longerRows, `n${protocol.pairs.longer_games}`), pairs.length * perArm);
  assert.equal(new Set(longerRows.map((row) => row.key)).size, longerRows.length);                    // nothing from the first study was replayed
  assert.equal(practice.length, 2 * pairs.length * protocol.pairs.longer_games);
  assert.deepEqual([...new Set(practice.filter((row) => row.pair === 3 && row.agent === 'a').map((row) => row.game))], Array.from({ length: protocol.pairs.longer_games }, (_, i) => i + 1));

  // The expert notebook on new kingdoms: both conditions play every game of both panels.
  run('expert-transfer', 'transfer');
  const movedRows = await lines('transfer', 'tests.jsonl');
  assert.equal(movedRows.length, 2 * 2 * 12);
  for (const panel of ['new_combos', 'new_cards'])
    assert.deepEqual([count(movedRows.filter((row) => row.panel === panel), 'empty'), count(movedRows.filter((row) => row.panel === panel), 'expert')], [12, 12]);

  // The replay refuses to start without a finished teacher study, then rewrites that study's notebooks without playing a practice game.
  assert.throws(() => run('replay', 'nothing-to-replay'), /finished teacher study/);
  const teacherPractice = (await lines('teacher', 'practice.jsonl')).length;
  await rm(path.join(dir, 'teacher', 'provenance.json'));
  run('replay', 'teacher');
  const arms = protocol.pairs.replay.arms.map((arm) => arm.name);
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'teacher', 'replay-arms.json'), 'utf8')), arms.map((arm) => ({ arm, failed: null, left: 0 })));
  assert.equal((await lines('teacher', 'practice.jsonl')).length, teacherPractice);
  for (const arm of arms)
    assert.ok((await readFile(path.join(dir, 'teacher', 'notebooks', `9-replay-${arm}-n${protocol.notes_games}.txt`), 'utf8')).startsWith('Rehearsal notebook'));
  const replayRows = (await lines('teacher', 'tests.jsonl')).slice(teacherRows.length);
  assert.equal(replayRows.length, arms.length * pairs.length * familiar.length);                     // against the bots only
  assert.deepEqual([...new Set(replayRows.map((row) => row.condition))].sort(), arms.map((arm) => `replay-${arm}`).sort());
  assert.ok(replayRows.every((row) => row.opponent !== 'model' && row.status === 'completed'));
  const paid = JSON.parse(await readFile(path.join(dir, 'teacher', 'paid-usage.json'), 'utf8'));
  assert.deepEqual([paid.requests, paid.usd, paid.cap_usd], [2 * pairs.length * protocol.notes_games, 0, protocol.pairs.replay.writer.cap_usd]);
  // The report scores both quick stages from their folders.
  const report = (out) => JSON.parse(execFileSync('python3', ['research/hillclimb/quick_report.py', path.join(dir, out), '--out', path.join(dir, out, 'public-report')], { stdio: 'pipe' }) && readFileSync(path.join(dir, out, 'public-report', 'results.json'), 'utf8'));
  const replayed = report('teacher'), transferred = report('transfer');
  assert.deepEqual(Object.keys(replayed.replay.arms).sort(), [...arms].sort());
  assert.equal(replayed.replay.arms.same.score.units, pairs.length);
  assert.equal(replayed.replay.arms.coins.against_practice_notebook.units, pairs.length);
  assert.deepEqual(Object.keys(transferred.transfer), ['new_combos', 'new_cards']);
  assert.equal(transferred.transfer.new_cards.difference.units, 2);
});

test('a paid model needs prices and a dollar cap, and the client stops before the cap', async () => {
  const base = { key: 'test-key-not-real', baseUrl: 'https://example.test/v1', sleep: async () => {}, model: 'thinkingmachines/Inkling-2-Small' };
  assert.throws(() => chatClient(base), /paid_model_refused/);
  assert.throws(() => chatClient({ ...base, paid: { capUsd: 0, prefill: 0.3, sample: 1 } }), /paid_model_refused/);
  assert.throws(() => chatClient({ ...base, paid: { capUsd: 3, prefill: 0.3 } }), /paid_model_refused/);
  let sent = 0;
  const reply = async () => { sent++; return { status: 200, ok: true, json: async () => ({ choices: [{ message: { content: 'note' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 3000 } }) }; };
  // Each reply costs 1000 * 0.30 + 3000 * 1.00 dollars per million tokens, which is $0.0033.
  const client = chatClient({ ...base, fetchImpl: reply, paid: { capUsd: 0.011, prefill: 0.3, sample: 1, spentUsd: 0.004 } });
  const ask = () => client.complete([{ role: 'user', content: 'hi' }], { temperature: 0.7, maxTokens: 4000 });
  assert.equal(await ask(), 'note');
  assert.ok(Math.abs(client.spentUsd() - 0.0073) < 1e-9);                 // earlier spending counts toward the cap
  // The next request could cost up to $0.004 for its reply alone, which would pass the cap, so it is not sent.
  await assert.rejects(ask(), /paid_cap_reached/);
  assert.equal(sent, 1);
  // Requests in flight reserve their worst case, so two cannot pass the cap together.
  const roomy = chatClient({ ...base, fetchImpl: reply, paid: { capUsd: 0.0075, prefill: 0.3, sample: 1 } });
  const both = await Promise.allSettled([0, 1].map(() => roomy.complete([{ role: 'user', content: 'hi' }], { temperature: 0.7, maxTokens: 4000 })));
  assert.deepEqual(both.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(chatClient({ ...base, model: 'm:free' }).spentUsd(), 0);
});

// A stand-in that picks a different listed option on every call, so every kind of card is bought and gain decisions come up.
const variedReply = (messages, call) => {
  const options = [...messages[1].content.split('Options:\n')[1].matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
  return `Reason: varied.\nChoice: ${options[(call * 7) % options.length]}`;
};

test('a game record rebuilt from saved decisions is the record the players saw, and can add buys by coin level', async () => {
  let gainDecisions = 0;
  for (const seed of ['1d', '2d', '3d']) {
    const game = await playGame(spec({ opponent: 'model', seed: seed.repeat(32), model_first: seed !== '2d' }), { complete: recorder(variedReply).complete, temperature: 0, maxTokens: 220 });
    const sides = [[MODEL_SEAT, game.row, game.journal, game.opponent.journal], [1 - MODEL_SEAT, game.opponent.row, game.opponent.journal, game.journal]];
    for (const [seat, row, own, theirs] of sides) {
      assert.equal(recapFromSaved({ kingdom: KINGDOM, row, own, theirs }), recapGame(game.review, seat));
      gainDecisions += own.filter((entry) => entry.kind === 'gain').length;
    }
  }
  assert.ok(gainDecisions > 0);                                           // cards gained without a buy are in the saved decisions too
  const buy = (coins, picked) => ({ kind: 'buy', turn: 1, coins, picked });
  const own = [buy(8, 'Duchy'), buy(9, 'Province'), buy(5, 'End buys'), buy(2, 'Copper'), { kind: 'gain', turn: 3, coins: 6, picked: 'Silver' }];
  const theirs = [buy(8, 'Province'), buy(11, 'Province'), buy(6, 'Gold'), buy(5, 'Silver')];
  assert.deepEqual(buysByCoins(own, theirs), ['What each player bought, by the coins they had for that buy:',
    '- With 8 or more coins: you bought Duchy 1, Province 1; the opponent bought Province 2.',
    '- With 6 coins: the opponent bought Gold 1.',
    '- With 5 coins: you bought nothing 1; the opponent bought Silver 1.',
    '- With 2 or fewer coins: you bought Copper 1.']);
  const row = { model_first: true, points: 0, vp_own: 10, vp_opponent: 30, turns_own: 9, turns_opponent: 9 };
  const record = recapFromSaved({ kingdom: KINGDOM, row, own, theirs, coins: true });
  assert.ok(record.includes('Cards you gained, in order: turn 1: Duchy; turn 1: Province; turn 1: Copper; turn 3: Silver\n'));   // a passed buy gains nothing
  assert.ok(record.indexOf('With 6 coins') < record.indexOf('Final score: you 10, opponent 30.') && record.endsWith('You lost.'));
  const plain = notebookMessages('OLD', record, 400)[1].content, compared = notebookMessages('OLD', record, 400, { compare: true })[1].content;
  assert.ok(!plain.includes('compare') && compared.includes('Before you rewrite it, compare what you and the opponent bought at each coin level. Rewrite your notebook now.'));
});

test('a replay rewrites the notebook once per saved game without playing, and resumes', async () => {
  let notes = 0;
  const { calls, complete } = recorder(() => `NOTE ${++notes}`);
  const saved = [];
  let state = null;
  const store = { progress: async () => state, record: async (done, notebook, truncated) => { saved.push({ done, notebook, truncated }); state = { done, notebook }; } };
  const recaps = ['RECORD A', 'RECORD B', 'RECORD C'];
  const first = await replayWriteups({ start: 'START', recaps, complete, config, store, compare: true, deadline: () => saved.length > 0 });
  assert.deepEqual(first, { done: 1, finished: false });
  assert.deepEqual(await replayWriteups({ start: 'IGNORED ON RESUME', recaps, complete, config, store, compare: true }), { done: 3, finished: true });
  assert.deepEqual(saved.map((entry) => [entry.done, entry.notebook]), [[1, 'NOTE 1'], [2, 'NOTE 2'], [3, 'NOTE 3']]);
  const asks = calls.map((c) => c.messages[1].content);
  assert.equal(asks.length, 3);                                           // no game decisions, only write-ups
  assert.ok(asks[0].includes('START') && asks[0].includes('RECORD A') && asks[1].includes('NOTE 1') && asks[1].includes('RECORD B') && asks[2].includes('NOTE 2'));
  assert.ok(asks.every((text) => text.includes('compare what you and the opponent bought')));
  assert.ok(calls.every((c) => c.settings.temperature === 0.7 && c.settings.maxTokens === 700));
  await assert.rejects(replayWriteups({ start: ' ', recaps, complete, config, store: { progress: async () => null, record: async () => {} } }), /empty_notebook_checkpoint/);
});
