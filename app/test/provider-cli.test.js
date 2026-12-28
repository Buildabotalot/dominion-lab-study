import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Keep the test offline even if the guard regresses and a key is present.
function run(script, args, rehearsal = false, command = '') {
  const block = 'data:text/javascript,globalThis.fetch%20%3D%20()%20%3D%3E%20process.exit(99)';
  return spawnSync(process.execPath, ['--import', block, 'app/scripts/' + script + '.js', ...args], {
    encoding: 'utf8', timeout: 15000,
    env: { ...process.env, npm_lifecycle_event: command, TINKER_API_KEY: 'fixture-only', OPENAI_API_KEY: 'fixture-only',
      OPENROUTER_API_KEY: 'fixture-only', NOTES_STUDY_REHEARSAL: rehearsal ? '1' : '0' },
  });
}

test('Provider commands refuse before fetching, reading inputs or creating run files without --live', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'provider-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [script, ...args] of [
    ['notes-study', 'smoke', '--schedule', 'missing', '--out', dir],
    ['reply-probe'], ['notebook-diagnostic'],
    ['endgame-positions', 'eval', '--positions', 'missing', '--out', path.join(dir, 'positions')],
    ['compatibility-game', 'missing', dir], ['muse-matched', 'private/missing'],
    ['muse-pilot', '--run', 'private/missing'], ['pilot-check', '--check-access'],
    ['gameplay-job', '--run'], ['gameplay-job', '--run', 'live'],
    ['model-run', '--manifest', 'missing', '--directory', dir], ['study-run', '--manifest', 'missing'],
    ['sonnet-series'], ['sonnet-both'],
  ]) {
    const result = run(script, args);
    assert.equal(result.status, 1, script + ': ' + result.stderr);
    assert.match(result.stderr, /--live.*offline|offline.*--live/i, script);
    assert.doesNotMatch(result.stderr, /fixture-only/);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('Live npm commands require the caller to pass --live explicitly', async () => {
  const { scripts } = JSON.parse(await readFile('package.json', 'utf8'));
  for (const [command, script] of [['study:live', 'study-run'], ['model:run', 'model-run']]) {
    assert.doesNotMatch(scripts[command], /--live/);
    const result = run(script, [], false, command);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--live.*offline/);
  }
});

test('Notes diagnostics use scripted replies in rehearsal even with a key present', () => {
  for (const script of ['reply-probe', 'notebook-diagnostic']) {
    const result = run(script, [], true);
    assert.equal(result.status, 0, result.stderr);
    const header = script === 'reply-probe' ? result.stdout.split('\n')[0] : result.stdout;
    assert.equal(JSON.parse(header).model, 'scripted-rehearsal');
  }
});
