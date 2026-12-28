// Researcher-only audit of an existing run; never changes the original evidence.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { replay } from '../src/runner.js';
import { applyAction } from '../src/engine.js';
import { compareFixedState } from '../src/fixed-state.js';
import { runtimeSourceDigest } from '../src/source-digest.js';

if (process.argv.length !== 3) throw new Error('Use node app/scripts/baseline-validate.js PRIVATE_RUN_DIRECTORY');
const directory = path.resolve(process.argv[2]);
const raw = await readFile(path.join(directory,'report.json'),'utf8');
const report = JSON.parse(raw), manifest = JSON.parse(await readFile(path.join(directory,'manifest.json'),'utf8'));
assert.equal(report.mode,'scripted_baseline_evaluation');
assert.equal(report.sourceDigest,manifest.sourceDigest);
assert.equal(report.games.length,manifest.schedule.length);
assert.equal(report.scheduled,manifest.schedule.length);
let checked = 0;
for (const [i,g] of report.games.entries()) {
  const scheduled = manifest.schedule[i];
  assert.equal(g.id,scheduled.id); assert.equal(g.pairId,scheduled.pairId);
  assert.equal(g.kingdomId,scheduled.kingdom.id); assert.deepEqual(g.bots,scheduled.bots);
  const record = JSON.parse(gunzipSync(await readFile(path.join(directory,'replays',`${g.id}.json.gz`))));
  const final = await replay(record);
  assert.deepEqual(final.result,g.result);
  assert(Object.values(g.checks).every(Boolean));
  checked++;
}
let rollouts = 0;
if (report.fixedStates.length) {
  const snapshot = JSON.parse(await readFile(path.join(directory,'fixed-state.json'),'utf8'));
  const record = JSON.parse(gunzipSync(await readFile(path.join(directory,'replays',`${snapshot.sourceGame}.json.gz`))));
  let rebuilt = structuredClone(record.initial);
  for (const e of record.ledger.slice(0,snapshot.step)) rebuilt = (await applyAction(rebuilt,e.actor,e.request)).state;
  assert.deepEqual(rebuilt,snapshot.state);
  for (const s of report.fixedStates) {
    assert.equal(s.sourceGame,snapshot.sourceGame); assert.equal(s.step,snapshot.step);
    assert.deepEqual(s.profiles,snapshot.profiles);
    const repeated = await compareFixedState(snapshot.state,{ candidates:s.rows.map(r => r.candidate),
      seeds:manifest.rolloutSeeds, profiles:snapshot.profiles });
    assert.deepEqual(repeated.outcomes,s.outcomes);
    assert.deepEqual(repeated.rows,s.rows);
    rollouts += repeated.outcomes.length;
  }
}
const evidence = { checkedAt:new Date().toISOString(), originalSourceDigest:report.sourceDigest,
  validationSourceDigest:await runtimeSourceDigest(), reportSHA256:createHash('sha256').update(raw).digest('hex'),
  gamesReplayed:checked, continuationsReproduced:rollouts,
  note:'Revalidation of saved evidence. Repeated continuations are not new independent observations.' };
const file = path.join(directory,`revalidation-${randomUUID()}.json`);
await writeFile(file,JSON.stringify(evidence,null,2),{mode:0o600,flag:'wx'});
console.log(JSON.stringify({file,...evidence},null,2));
