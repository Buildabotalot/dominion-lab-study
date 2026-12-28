import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/study-run.js", import.meta.url));
const run = (cwd, args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 });
async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), "dominion-study-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Study CLI dry-run creates no files; missing, duplicate and unknown arguments cannot start a game", async (t) => {
  const root = await directory(t);
  const preview = run(root, ["--dry-run", "--directory", "uncreated", "--lineages", "2"]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).totalGames, 20);
  for (const args of [["--directory"], ["--config"], ["--resume"], ["--lineages", "--dry-run"],
    ["--lineages", "1", "--lineages", "2"], ["--max-attempts", "0"], ["--unknown"], ["--resume", "missing"],
    ["--dry-run", "--resume", "missing"], ["--directory", "a", "--resume", "b"]]) {
    const outcome = run(root, args);
    assert.equal(outcome.status, 1, JSON.stringify({ args, stdout: outcome.stdout, stderr: outcome.stderr }));
  }
  assert.deepEqual(await readdir(root), []);
});

test("Study CLI rejects private or oversized configuration without printing its contents or creating a journal", async (t) => {
  const root = await directory(t), file = path.join(root, "config.json");
  for (const contents of ['PRIVATE_SECRET_CANARY invalid json', JSON.stringify({ seed: 'PRIVATE_SECRET_CANARY' }), JSON.stringify({ padding: 'x'.repeat(70000) })]) {
    await writeFile(file, contents);
    const outcome = run(root, ["--config", file, "--directory", "uncreated"]);
    assert.equal(outcome.status, 1, outcome.stderr);
    assert.ok(!outcome.stdout.includes('PRIVATE_SECRET_CANARY') && !outcome.stderr.includes('PRIVATE_SECRET_CANARY'));
    assert.deepEqual(await readdir(root), ["config.json"]);
  }
});

test("Study CLI stops between attempts and resumes the same schedule with its frozen configuration", async (t) => {
  const root = await directory(t), config = path.join(root, "config.json"), target = path.join(root, "study");
  await writeFile(config, JSON.stringify({ maxDecisions: 1, opponentFamilies: ["money"], kingdomId: "first-game" }));
  let outcome = run(root, ["--config", config, "--directory", target, "--max-attempts", "1"]);
  assert.equal(outcome.status, 0, outcome.stderr);
  const first = JSON.parse(await readFile(path.join(target, "report.json"), "utf8"));
  assert.equal(first.attempts.length, 1); assert.equal(first.status, "running");
  const journal = await readFile(path.join(target, "events.jsonl"), "utf8");
  outcome = run(root, ["--resume", target, "--lineages", "2"]);
  assert.equal(outcome.status, 1); assert.match(outcome.stderr, /study_config_mismatch/);
  assert.equal(await readFile(path.join(target, "events.jsonl"), "utf8"), journal);
  outcome = run(root, ["--resume", target]);
  assert.equal(outcome.status, 0, outcome.stderr);
  const done = JSON.parse(await readFile(path.join(target, "report.json"), "utf8"));
  assert.equal(done.attempts.length, 10); assert.equal(done.status, "finished");
  assert.deepEqual(done.schedule, first.schedule); assert.deepEqual(done.provenance, first.provenance);
  assert.deepEqual(done.attempts[0], first.attempts[0]);
  assert.equal(done.analysis.failures.blocked_by_learning_failure, 5);
  assert.equal(done.apiSpendUSD, 0);
});

test("Live CLI previews without credentials or files, rejects ambiguous flags, and never enables a disabled manifest", async (t) => {
  const root = await directory(t), file = path.join(root, 'live.json');
  const manifest = JSON.parse(await readFile(new URL('../../experiments/sol-study.example.json', import.meta.url), 'utf8'));
  await writeFile(file, JSON.stringify(manifest));
  const preview = run(root, ['--live','--manifest',file,'--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout);
  assert.equal(plan.totalGames, 13); assert.equal(plan.executionEnabled, false);
  assert.equal(plan.totalAllowanceUSD, 0); assert.equal(plan.mode, 'model_study_plan');
  for (const args of [['--live'], ['--manifest',file], ['--live','--manifest',file,'--config',file],
    ['--live','--manifest',file,'--learning-games','5'], ['--live','--manifest',file],
    ['--max-steps','0'], ['--max-steps','20001'], ['--dry-run','--max-steps','3']]) {
    const outcome = run(root,args); assert.equal(outcome.status,1,JSON.stringify(args));
  }
  assert.deepEqual(await readdir(root),['live.json']);
});

test("A bounded CLI invocation can stop inside a game and resume its original journal", async (t) => {
  const root = await directory(t), target = path.join(root,'study');
  let outcome = run(root,['--directory',target,'--max-steps','1']);
  assert.equal(outcome.status,0,outcome.stderr);
  const first = JSON.parse(await readFile(path.join(target,'report.json'),'utf8'));
  assert.equal(first.attempts.length,0); assert.ok(first.active.id);
  const gameFile=path.join(target,'games',first.active.id,'events.jsonl');
  const prefix=await readFile(gameFile,'utf8');
  outcome=run(root,['--resume',target,'--max-steps','1']);
  assert.equal(outcome.status,0,outcome.stderr);
  const next=JSON.parse(await readFile(path.join(target,'report.json'),'utf8'));
  assert.equal(next.active.id,first.active.id);
  assert.ok((await readFile(gameFile,'utf8')).startsWith(prefix));
  assert.equal(next.active.calls,first.active.calls+1);
});

test("Notebook CLI requires an explicit text-only import and previews without exposing its contents", async t => {
  const root = await directory(t), config = path.join(root, 'config.json'), notebook = path.join(root, 'notebook.json');
  const source = { version: 'notebook-1', model: 'gpt-6.1-sol', files: { 'plan.txt': 'PRIVATE_NOTE_CANARY' },
    source: { kind: 'synthetic_fixture', id: 'fixture', game: 7, limitations: 'Synthetic input for testing.' } };
  await writeFile(config, JSON.stringify({ design: 'notebook_transfer', probePairs: 1, maxDecisions: 1 }));
  await writeFile(notebook, JSON.stringify(source));
  let result = run(root, ['--config', config, '--directory', 'uncreated']);
  assert.equal(result.status, 1); assert.match(result.stderr, /notebook_required/);
  result = run(root, ['--config', config, '--notebook', notebook, '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).totalGames, 2);
  assert.equal(JSON.parse(result.stdout).notebook.fileCount, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_NOTE_CANARY/);
  for (const contents of ['PRIVATE_NOTE_CANARY invalid', JSON.stringify({ ...source, seed: 'PRIVATE_NOTE_CANARY' }),
    JSON.stringify({ ...source, files: { 'plan.txt': 'PRIVATE_NOTE_CANARY'.repeat(10000) } })]) {
    await writeFile(notebook, contents);
    result = run(root, ['--config', config, '--notebook', notebook, '--directory', 'uncreated']);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_NOTE_CANARY/);
  }
  assert.deepEqual((await readdir(root)).sort(), ['config.json', 'notebook.json']);
});

test("Native notebook importer selects exact authored text, excludes other data, and refuses overwrite", async t => {
  const root = await directory(t), source = path.join(root, 'source.json');
  const importer = fileURLToPath(new URL('../scripts/notebook-import.js', import.meta.url));
  const pilot = { mode: 'codex_head_to_head_exploratory', id: 'fixture', models: ['gpt-6-astra', 'gpt-6.1-sol'],
    researcher: 'PRIVATE_RESEARCHER_CANARY', games: [{ game: 7, result: { status: 'completed' },
      memoryAfter: ['OTHER_PLAYER_CANARY', '  Exact own note.\nSecond line.\n'] }] };
  await writeFile(source, JSON.stringify(pilot));
  const args = [importer, '--source', source, '--player', 'sol', '--game', '7', '--out', 'private/selected.json'];
  let result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const output = await readFile(path.join(root, 'private/selected.json'), 'utf8'), bundle = JSON.parse(output);
  assert.deepEqual(bundle.files, { 'notebook.txt': pilot.games[0].memoryAfter[1] });
  assert.equal(bundle.model, 'gpt-6.1-sol'); assert.equal(bundle.source.game, 7);
  assert.doesNotMatch(output + result.stdout, /PRIVATE_RESEARCHER_CANARY|OTHER_PLAYER_CANARY/);
  assert.doesNotMatch(result.stdout, /Exact own note/);
  result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.notEqual(result.status, 0);
  assert.equal(await readFile(path.join(root, 'private/selected.json'), 'utf8'), output);
});
