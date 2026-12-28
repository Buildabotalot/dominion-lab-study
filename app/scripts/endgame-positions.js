#!/usr/bin/env node
// Builds and scores positions with a provable best move.
//   build --schedule <file> --out <dir>     plays scripted games and writes positions-train.jsonl and positions-test.jsonl
//   eval  --positions <file> --out <dir> --live    asks the model each position once at the test temperature and grades it
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { harvestGame, pairPositions, positionMessages, gradePosition, summarizePositions } from '../src/endgame-positions.js';
import { parseChoice } from '../src/notes-player.js';
import { chatClient } from '../src/tinker-chat.js';
import { rehearsalClient } from '../src/notes-rehearsal.js';
import { args, notesRehearsal } from './live-mode.js';

const [mode, ...rest] = args;
const rehearsal = mode === 'eval' && notesRehearsal();
const flag = (name, fallback) => { const i = rest.indexOf(`--${name}`); return i < 0 ? fallback : rest[i + 1]; };
const out = path.resolve(flag('out', '.'));
await mkdir(out, { recursive: true });
const slim = (p, split) => ({ id: p.id, split, kind: p.kind, pair: p.pair ?? null, features: p.features, correct: p.correct,
  options: p.view.decision.options.map((o) => ({ id: o.id, label: o.card ?? o.label })), messages: positionMessages(p) });

if (mode === 'build') {
  const schedule = JSON.parse(await readFile(path.resolve(flag('schedule')), 'utf8'));
  for (const split of ['train', 'test']) {
    let found = [];
    for (const game of schedule[split]) found = found.concat(await harvestGame(game));
    const kept = split === 'test' ? pairPositions(found) : found;   // the test set is pairs only
    await writeFile(path.join(out, `positions-${split}.jsonl`), kept.map((p) => JSON.stringify(slim(p, split))).join('\n') + '\n', { mode: 0o600 });
    console.log(`${split}: ${schedule[split].length} games, ${found.length} provable positions, ${kept.length} kept`);
  }
} else if (mode === 'eval') {
  const protocol = JSON.parse(await readFile(new URL('../../research/hillclimb/protocol.json', import.meta.url), 'utf8'));
  const config = protocol.practice;
  // NOTES_AT_ONCE overrides how many positions are asked at once. Used to find the provider's rate limit.
  const atOnce = Number(process.env.NOTES_AT_ONCE) || config.concurrency;
  const client = rehearsal ? rehearsalClient()
    : chatClient({ key: process.env.TINKER_API_KEY, baseUrl: config.api_base, model: flag('model', config.model), extraBody: config.extra_body });
  const positions = (await readFile(path.resolve(flag('positions')), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)).slice(0, Number(flag('limit', '100000')));
  const file = path.join(out, 'position-rows.jsonl');
  let done = [];
  try { done = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* first run */ }
  const seen = new Set(done.map((r) => r.id)), queue = positions.filter((p) => !seen.has(p.id));
  let next = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (next < queue.length) {
      const p = queue[next++];
      const reply = await client.complete(p.messages, { temperature: config.test_temperature, maxTokens: config.decision_max_tokens });
      const choice = parseChoice(reply, { options: p.options });
      const row = { id: p.id, kind: p.kind, pair: p.pair, features: p.features, valid: choice !== null, choice, correct: choice === null ? 0 : gradePosition(p, choice) };
      done.push(row);
      await appendFile(file, JSON.stringify(row) + '\n', { mode: 0o600 });
    }
  }));
  const summary = { model: client.model, ...summarizePositions(done), invalid: done.filter((r) => !r.valid).length,
    asked_this_run: queue.length, at_once: atOnce, seconds: Math.round((Date.now() - started) / 1000), usage: client.usage };
  await writeFile(path.join(out, 'position-summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
} else {
  console.error('Usage: endgame-positions.js build --schedule <file> --out <dir> | eval --positions <file> --out <dir> [--limit N] [--model ID] [--live]');
  process.exit(2);
}
