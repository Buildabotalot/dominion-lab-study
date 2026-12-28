#!/usr/bin/env node
// Runs the notes study: baseline tests with no notebook, practice games per lineage with a
// self-written notebook, then frozen-notebook tests. Resumable. State lives under --out, never in git.
// The pairs stages swap the practice partner: two copies of the model play each other instead of a scripted bot.
//   pairs-teacher: the partner is a copy that holds the expert notebook and never rewrites it.
//   pairs-longer:  continues a finished pairs study (its files copied into --out) to more games, and tests the later notebook.
//   expert:        no practice. Tests the hand-written expert notebook beside the model with no notebook.
//   replay:        plays no practice games. Rewrites notebooks through the saved games of a finished teacher study
//                  (its files copied into --out), one arm per write-up variant, and tests each arm's last notebook against the bots.
//   expert-transfer: the expert notebook and no notebook on kingdoms the notebook was not written for.
//   node app/scripts/notes-study.js <stage> --schedule <file> --out <dir> [--deadline-minutes N] [--live]
import { appendFile, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { chatClient } from '../src/tinker-chat.js';
import { evaluate, practiceLineage, practicePair, replayWriteups, smokeReplyStats, testConditions, MODEL_OPPONENT } from '../src/notes-study.js';
import { recapFromSaved } from '../src/notes-player.js';
import { rehearsalClient } from '../src/notes-rehearsal.js';
import { args, notesRehearsal } from './live-mode.js';

const rehearsal = notesRehearsal();
const [stage, ...rest] = args;
const flag = (name, fallback) => { const i = rest.indexOf(`--${name}`); return i < 0 ? fallback : rest[i + 1]; };
const STAGES = ['smoke', 'run', 'pairs', 'pairs-smoke', 'pairs-teacher', 'pairs-longer', 'expert', 'replay', 'expert-transfer'];
if (!STAGES.includes(stage) || !flag('schedule') || !flag('out')) {
  console.error(`Usage: notes-study.js ${STAGES.join('|')} --schedule <file> --out <dir> [--deadline-minutes N] [--live]`);
  process.exit(2);
}
const out = path.resolve(flag('out')), started = Date.now();
const minutes = Number(flag('deadline-minutes', '300'));
const deadline = () => Date.now() - started > minutes * 60000;
const protocol = JSON.parse(await readFile(new URL('../../research/hillclimb/protocol.json', import.meta.url), 'utf8'));
const config = protocol.practice;
// NOTES_AT_ONCE overrides how many test games play at once in this run. It changes speed, not results.
const atOnce = Number(process.env.NOTES_AT_ONCE) || config.concurrency;
const schedule = JSON.parse(await readFile(path.resolve(flag('schedule')), 'utf8'));
await mkdir(path.join(out, 'notebooks'), { recursive: true });

// One study, one design: refuse to resume if the settings or the player code changed since this folder was started.
// How many games play at once changes speed, not results, so it stays out of the hash and can change between runs.
const hash = createHash('sha256');
const { concurrency: gamesAtOnce, ...practiceDesign } = protocol.practice;
hash.update(JSON.stringify({ ...protocol, practice: practiceDesign }));
for (const file of ['../src/notes-player.js', '../src/notes-study.js', '../src/tinker-chat.js', `../../${config.pairs.expert_notebook}`])
  hash.update(await readFile(new URL(file, import.meta.url)));
const expert = (await readFile(new URL(`../../${config.pairs.expert_notebook}`, import.meta.url), 'utf8')).trim();
const provenance = { design: hash.digest('hex'), stage, rehearsal };
const provenanceFile = path.join(out, 'provenance.json');
try {
  const earlier = JSON.parse(await readFile(provenanceFile, 'utf8'));
  if (earlier.design !== provenance.design || earlier.rehearsal !== provenance.rehearsal || earlier.stage !== stage) {
    console.error('This folder holds results from a different design. Start a new output folder; do not mix runs.');
    process.exit(3);
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  await writeFile(provenanceFile, JSON.stringify({ ...provenance, commit: process.env.GITHUB_SHA ?? null, started: new Date().toISOString() }));
}
if (stage === 'smoke') {
  try {
    const saved = JSON.parse(await readFile(path.join(out, 'smoke.json'), 'utf8'));
    console.log(`Smoke already measured: ${saved.status}. Reusing this attempt's report.`);
    process.exit(0);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
// NOTES_STUDY_REHEARSAL=1 swaps the model for a scripted stand-in: no network, no key, same pipeline.
const client = rehearsal ? rehearsalClient()
  : chatClient({ key: process.env.TINKER_API_KEY, baseUrl: config.api_base, model: config.model, extraBody: config.extra_body });

const readLines = async (file) => {
  try { return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};
const append = (file, value) => appendFile(path.join(out, file), JSON.stringify(value) + '\n', { mode: 0o600 });
const store = {
  async progress(lineage) {
    try { return JSON.parse(await readFile(path.join(out, 'notebooks', `${lineage}-latest.json`), 'utf8')); } catch { return null; }
  },
  async record(lineage, done, { row, journal, notebook, truncated, notebookChecks }) {
    if (row) { await append('practice.jsonl', { lineage, game: done, truncated, ...row }); await append('journals.jsonl', { id: row.id, journal }); }
    await writeFile(path.join(out, 'notebooks', `${lineage}-latest.json`), JSON.stringify({ done, notebook, notebookChecks }), { mode: 0o600 });
  },
  snapshot: (lineage, done, notebook) => writeFile(path.join(out, 'notebooks', `${lineage}-n${done}.txt`), notebook, { mode: 0o600 }),
};
// Both agents of a pair keep every version of their notebook. Agent a's files are named like a lineage's snapshots,
// so its frozen notebooks are read for testing the same way.
const pairStore = {
  async progress(pair) {
    try { return JSON.parse(await readFile(path.join(out, 'notebooks', `${pair}-pair-latest.json`), 'utf8')); } catch { return null; }
  },
  async record(pair, done, { rows, journals, notebooks, truncated }) {
    for (const [agent, side] of ['a', 'b'].entries()) {
      if (rows) {
        await append('practice.jsonl', { pair, agent: side, game: done, truncated: truncated[agent], ...rows[agent] });
        await append('journals.jsonl', { id: `${rows[agent].id}:${side}`, journal: journals[agent] });
      }
      await writeFile(path.join(out, 'notebooks', side === 'a' ? `${pair}-n${done}.txt` : `${pair}-b-n${done}.txt`), notebooks[agent], { mode: 0o600 });
    }
    await writeFile(path.join(out, 'notebooks', `${pair}-pair-latest.json`), JSON.stringify({ done, notebooks }), { mode: 0o600 });
  },
};
const notebookFor = async (c) => c.text ?? (c.lineage === null ? '' : readFile(path.join(out, 'notebooks', `${c.lineage}-n${c.snapshot}.txt`), 'utf8'));
// The practice kingdom's new deals: against the bots on the first `bots` blocks, and against an unpracticed copy of the model on the first `model` blocks.
const pairPanels = (bots, model) => {
  const blocks = [...new Set(schedule.tests.familiar.map((g) => g.block))];
  const firstBlocks = (count) => { const keep = new Set(blocks.slice(0, count)); return schedule.tests.familiar.filter((g) => keep.has(g.block)); };
  return { bots: firstBlocks(bots), model: firstBlocks(model).filter((g) => g.opponent === config.bots[0])
    .map((g) => ({ ...g, opponent: MODEL_OPPONENT, id: `${g.block}:${MODEL_OPPONENT}:${g.model_first ? 'first' : 'second'}` })) };
};
const arm = (name, lineage, snapshot, text) => ({ name, lineage, snapshot, panels: ['bots', 'model'], ...(text === undefined ? {} : { text }) });

// Every condition's games share one queue, so a run with many small conditions still plays `concurrency` games at once.
async function runTests(conditions, panels, limit = Infinity, onGame, concurrency = atOnce) {
  const done = new Set((await readLines(path.join(out, 'tests.jsonl'))).map((r) => r.key));
  const notebooks = new Map(), games = [];
  for (const condition of conditions) {
    const tag = `${condition.name}|${condition.lineage ?? '-'}`;
    notebooks.set(tag, await notebookFor(condition));
    for (const g of condition.panels.flatMap((p) => panels[p]).slice(0, limit)) games.push({ ...g, id: `${tag}|${g.id}`, tag, condition });
  }
  const result = await evaluate({ games, complete: client.complete, notebook: (game) => notebooks.get(game.tag), config, done, concurrency, deadline,
    onRow: async (row, journal, game) => {
      await append('tests.jsonl', { key: row.id, condition: game.condition.name, lineage: game.condition.lineage, ...row, id: row.id.split('|').slice(2).join('|') });
      await append('journals.jsonl', { id: row.id, journal });
      onGame?.(row, journal);
    } });
  console.log(`tests ${[...new Set(conditions.map((c) => c.name))].join(', ')}: played ${result.played}, remaining ${result.remaining}`);
  return result.remaining;
}

const lineages = Object.keys(schedule.practice).slice(0, config.notes_lineages);
const conditions = testConditions(config, schedule.tests);
let remaining = 0;
try {
  if (stage === 'smoke') {
    // Two practice games with notebook updates, then six fresh test games. Measures speed and reply validity.
    const t0 = Date.now();
    const smokeConfig = { ...config, notes_snapshots: [0, 2] };
    const previous = await store.progress('smoke');
    const notebooks = previous?.notebookChecks ?? [];
    const previousPractice = await readLines(path.join(out, 'practice.jsonl')), previousTests = await readLines(path.join(out, 'tests.jsonl'));
    const journals = new Map((await readLines(path.join(out, 'journals.jsonl'))).map(({ id, journal }) => [id, journal]));
    const savedGame = (row) => {
      const id = row.key ?? row.id;
      if (!journals.has(id)) throw new Error('Missing smoke decision journal');
      return { id, status: row.status, journal: journals.get(id) };
    };
    const games = previousPractice.map(savedGame);
    const smokeStore = { ...store, record: (lineage, done, entry) => store.record(lineage, done, { ...entry, notebookChecks: notebooks }) };
    const onGame = (row, journal) => games.push({ id: row.id, status: row.status, journal });
    let emptyNotebook = false;
    try {
      await practiceLineage({ lineage: 'smoke', games: schedule.practice[lineages[0]].slice(0, 2),
        complete: client.complete, config: smokeConfig, store: smokeStore, deadline, onGame, onNotebook: (note) => notebooks.push(note) });
    } catch (error) {
      if (error.message !== 'empty_notebook') throw error;
      emptyNotebook = true;
    }
    const practicePlayed = games.length;
    const t1 = Date.now();
    let practiceSeconds = null, testSeconds = null;
    if (!emptyNotebook) {
      if (practicePlayed !== 2 || notebooks.length !== 3) throw new Error('Incomplete smoke practice');
      practiceSeconds = previous ? null : (t1 - t0) / 1000 / 2;
      games.push(...previousTests.map(savedGame));
      await runTests([{ name: 'smoke-empty', lineage: null, snapshot: null, panels: ['familiar'] }], schedule.tests, 6, onGame);
      if (games.length !== 8) throw new Error('Incomplete smoke games');
      testSeconds = previousTests.length ? null : (Date.now() - t1) / 1000 / 6;
    }
    if (games.some((game) => game.status !== 'completed')) throw new Error('Incomplete smoke games');
    const { counts, examples } = smokeReplyStats(games, { allowEmpty: emptyNotebook });
    await writeFile(path.join(out, 'smoke-rejected-replies.json'), JSON.stringify(examples, null, 2), { mode: 0o600 });
    const testGames = conditions.reduce((n, c) => n + c.panels.reduce((m, p) => m + schedule.tests[p].length, 0), 0);
    const practiceGames = lineages.length * config.notes_games;
    const lacksTiming = practiceSeconds === null || testSeconds === null;
    const review = emptyNotebook || notebooks.some((note) => note.truncated) || counts.invalid_reply_rate > 0.02 || lacksTiming;
    await writeFile(path.join(out, 'smoke.json'), JSON.stringify({ status: review ? 'review_required' : 'ok',
      model: client.model, usage: client.usage, notebooks, ...counts,
      games_played: { practice: practicePlayed, tests: games.length - practicePlayed },
      seconds_per_practice_game: practiceSeconds, seconds_per_test_game_at_6_parallel: testSeconds,
      study_games: { practice: practiceGames, tests: testGames },
      // The smoke plays 6 test games at once and the study plays atOnce at once, so test time scales by that ratio.
      projected_hours: lacksTiming ? null : (practiceGames * practiceSeconds / lineages.length
        + testGames * testSeconds * Math.min(6, atOnce) / atOnce) / 3600 }, null, 2));
  } else if (stage === 'expert') {
    // No practice. The expert notebook and no notebook play the same deals, so the gap is what a correct notebook is worth.
    const panels = pairPanels(config.pairs.expert_bot_test_blocks, config.pairs.model_test_blocks);
    remaining += await runTests([arm('empty', null, null), arm('expert', null, null, expert)], panels);
  } else if (stage === 'expert-transfer') {
    // The same two conditions on new kingdoms: card sets the notebook was not written for, and sets with cards it never names.
    const panels = { new_combos: schedule.tests.new_combos, new_cards: schedule.tests.new_cards };
    const on = (name, text) => ({ name, lineage: null, snapshot: null, panels: Object.keys(panels), ...(text === undefined ? {} : { text }) });
    remaining += await runTests([on('empty'), on('expert', expert)], panels);
  } else if (stage === 'replay') {
    // Each pair's learner notebook is rewritten through the 25 games that pair already played, once per arm.
    // Arms differ only in the write-up: the record and ask the learner saw, or with the by-coin comparison, and who writes.
    const replay = config.pairs.replay, games = config.notes_games;
    const pairs = lineages.map(Number);
    const rows = new Map((await readLines(path.join(out, 'practice.jsonl'))).filter((r) => r.agent === 'a' && r.status === 'completed').map((r) => [`${r.pair}:${r.game}`, r]));
    const journals = new Map((await readLines(path.join(out, 'journals.jsonl'))).filter(({ id }) => id.startsWith('practice:')).map(({ id, journal }) => [id, journal]));
    const saved = (pair, game) => ({ row: rows.get(`${pair}:${game}`), own: journals.get(`practice:${pair}:${game - 1}:a`), theirs: journals.get(`practice:${pair}:${game - 1}:b`) });
    for (const pair of pairs) for (let game = 1; game <= games; game++) {
      const { row, own, theirs } = saved(pair, game);
      if (!row || !own || !theirs) throw new Error('The finished teacher study this stage replays is not in the output folder.');
    }
    // The paid writer has its own dollar cap, counted across restarts of this stage.
    const paidFile = path.join(out, 'paid-usage.json');
    let earlier = { requests: 0, prompt_tokens: 0, completion_tokens: 0, usd: 0 };
    try { earlier = JSON.parse(await readFile(paidFile, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const writer = replay.writer;
    const paidClient = rehearsal ? rehearsalClient()
      : writer.cap_usd === 0 ? null : chatClient({ key: process.env.TINKER_API_KEY, baseUrl: config.api_base, model: writer.model, extraBody: config.extra_body,
        paid: { capUsd: writer.cap_usd, prefill: writer.prefill, sample: writer.sample, spentUsd: earlier.usd } });
    const savePaid = () => writeFile(paidFile, JSON.stringify({ model: paidClient.model, cap_usd: writer.cap_usd,
      requests: earlier.requests + paidClient.usage.requests, prompt_tokens: earlier.prompt_tokens + paidClient.usage.prompt_tokens,
      completion_tokens: earlier.completion_tokens + paidClient.usage.completion_tokens,
      usd: paidClient.spentUsd?.() ?? 0 }));
    const file = (pair, arm, name) => path.join(out, 'notebooks', `${pair}-replay-${arm}-${name}`);
    const armStore = (pair, arm) => ({
      async progress() { try { return JSON.parse(await readFile(file(pair, arm, 'latest.json'), 'utf8')); } catch { return null; } },
      async record(done, notebook, truncated) {
        await writeFile(file(pair, arm, `n${done}.txt`), notebook, { mode: 0o600 });
        await writeFile(file(pair, arm, 'latest.json'), JSON.stringify({ done, notebook, truncated }), { mode: 0o600 });
      },
    });
    const outcomes = await Promise.all(replay.arms.map(async (arm) => {
      const paid = arm.writer === 'paid';
      if (paid && !paidClient) return { arm: arm.name, failed: 'paid_writer_disabled', left: 0 };
      let failed = null;
      const done = await Promise.all(pairs.map(async (pair) => {
        const recaps = Array.from({ length: games }, (_, i) => recapFromSaved({ kingdom: schedule.practice[pair][i].kingdom, ...saved(pair, i + 1), coins: arm.compare }));
        try {
          return await replayWriteups({ start: await readFile(path.join(out, 'notebooks', `${pair}-n0.txt`), 'utf8'), recaps,
            complete: (paid ? paidClient : client).complete, config, store: armStore(pair, arm.name), compare: arm.compare,
            deadline: () => deadline() || Boolean(failed) });
        } catch (error) {
          // A paid writer that is refused or reaches its cap stops its own arms. The free arms go on and the report names what is missing.
          if (!paid) throw error;
          failed ??= error.message;
          return { done: 0, finished: false };
        } finally { if (paid) await savePaid(); }
      }));
      return { arm: arm.name, failed, left: failed ? 0 : done.reduce((n, d) => n + (games - d.done), 0) };
    }));
    await writeFile(path.join(out, 'replay-arms.json'), JSON.stringify(outcomes));
    for (const o of outcomes) console.log(`replay ${o.arm}: ${o.failed ? `stopped, ${o.failed}` : o.left ? `${o.left} write-ups left` : 'all write-ups done'}`);
    remaining += outcomes.reduce((n, o) => n + o.left, 0);
    const ready = outcomes.filter((o) => !o.failed && !o.left);
    const panels = { bots: pairPanels(replay.bot_test_blocks, 0).bots };
    const conditions = [];
    for (const { arm } of ready) for (const pair of pairs)
      conditions.push({ name: `replay-${arm}`, lineage: pair, snapshot: games, panels: ['bots'], text: await readFile(file(pair, arm, `n${games}.txt`), 'utf8') });
    if (conditions.length) remaining += await runTests(conditions, panels);
  } else if (stage.startsWith('pairs')) {
    // Two copies of the model practice against each other. Agent a's notebook is then frozen and tested in a fresh copy
    // on the practice kingdom, against an unpracticed copy of the model and against the bots it never practiced with.
    // The smoke plays one practice game and one block of each test, to check the live path and time it.
    const sample = stage === 'pairs-smoke', longer = stage === 'pairs-longer';
    const full = { pairs: config.notes_lineages, games: longer ? config.pairs.longer_games : config.notes_games,
      bots: config.pairs.bot_test_blocks, model: config.pairs.model_test_blocks };
    const size = sample ? { pairs: 1, games: 1, bots: 1, model: 1 } : full;
    const pairs = lineages.slice(0, size.pairs).map(Number);
    const firstBlocks = (count) => pairPanels(count, 0).bots;
    const panels = pairPanels(size.bots, size.model);
    if (longer) {
      // This stage only continues a finished pairs study. Without that study's files it would quietly start a new one.
      for (const pair of pairs) if (!((await pairStore.progress(pair))?.done >= config.notes_games)) throw new Error('The finished pairs study this stage continues is not in the output folder.');
    }
    const deals = (pair) => [...schedule.practice[pair], ...(schedule.practice_more?.[pair] ?? [])];
    const before = [arm('empty', null, null), ...pairs.map((pair) => arm('n0', pair, 0))];
    // The longer stage also lists the notebook the first study ended on; its games are already recorded, so only the later notebook plays.
    const after = (longer ? [config.notes_games, size.games] : [size.games]).flatMap((games) => pairs.map((pair) => arm(`n${games}`, pair, games)));
    const practice = (games) => Promise.all(pairs.map((pair) => practicePair({ pair, games: deals(pair).slice(0, games),
      complete: client.complete, config, store: pairStore, deadline, teacher: stage === 'pairs-teacher' ? expert : null })));
    const timed = async (work) => { const t0 = Date.now(), value = await work; return { value, seconds: (Date.now() - t0) / 1000 }; };
    await practice(0);   // starting notebooks only, so the before-practice tests can run while the pairs practice
    const [played, tested] = await Promise.all([timed(practice(size.games)),
      timed(runTests(sample ? before.slice(1) : before, panels, Infinity, undefined, Math.max(1, atOnce - pairs.length)))]);
    remaining += tested.value + played.value.reduce((n, p) => n + (size.games - p.done), 0);
    if (!sample && played.value.every((p) => p.finished)) remaining += await runTests(after, panels);
    if (sample) {
      const practiceRows = await readLines(path.join(out, 'practice.jsonl')), testRows = await readLines(path.join(out, 'tests.jsonl'));
      const { counts } = smokeReplyStats(await readLines(path.join(out, 'journals.jsonl')));
      const finished = remaining === 0 && [...practiceRows, ...testRows].every((row) => row.status === 'completed');
      // A test game against the model takes about as long as a practice game, and a game against a bot about half of that.
      const modelGame = played.seconds / size.games, botGame = modelGame / 2;
      const perArm = panels.bots.length * (full.bots / size.bots) * botGame + panels.model.length * (full.model / size.model) * modelGame;
      const hours = (work, workers) => Math.max(modelGame, work / workers) / 3600;
      await writeFile(path.join(out, 'smoke.json'), JSON.stringify({ status: finished && counts.invalid_reply_rate <= 0.02 && !practiceRows.some((row) => row.truncated) ? 'ok' : 'review_required',
        model: client.model, usage: client.usage, ...counts,
        games_played: { practice: practiceRows.length / 2, tests: testRows.length },
        seconds_per_practice_game: modelGame, seconds_for_the_test_batch: tested.seconds,
        // Two weak players can take long to end a game, and a game that reaches the engine's turn limit is not scored.
        own_turns_per_game: { practice: practiceRows.map((row) => row.turns_own), against_model: testRows.filter((row) => row.opponent === MODEL_OPPONENT).map((row) => row.turns_own),
          against_bots: testRows.filter((row) => row.opponent !== MODEL_OPPONENT).map((row) => row.turns_own) },
        study_games: { practice: full.pairs * full.games, tests: (2 * full.pairs + 1) * (firstBlocks(full.bots).length + firstBlocks(full.model).length / config.bots.length) },
        projected_hours: Math.max(full.games * modelGame / 3600, hours((full.pairs + 1) * perArm, Math.max(1, atOnce - full.pairs))) + hours(full.pairs * perArm, atOnce) }, null, 2));
    }
  } else {
    // Baseline first, so fresh win rates exist even if practice is interrupted.
    remaining += await runTests(conditions.filter((c) => c.lineage === null), schedule.tests);
    const practiced = await Promise.all(lineages.map((lineage) => practiceLineage({ lineage: Number(lineage), games: schedule.practice[lineage], complete: client.complete, config, store, deadline })));
    remaining += practiced.reduce((n, p, i) => n + (schedule.practice[lineages[i]].length - p.done), 0);
    if (practiced.every((p) => p.finished)) remaining += await runTests(conditions.filter((c) => c.lineage !== null), schedule.tests);
  }
} finally {
  await writeFile(path.join(out, 'usage.json'), JSON.stringify({ model: client.model, ...client.usage, at: new Date().toISOString() }));
}
if (remaining > 0) await writeFile(path.join(out, 'CONTINUE'), String(remaining));
else await rm(path.join(out, 'CONTINUE'), { force: true });
console.log(remaining > 0 ? `Stopped with ${remaining} games left. Run again to resume.` : `Stage ${stage} complete.`);
