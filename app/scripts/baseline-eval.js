import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { KINGDOMS } from '../src/cards.js';
import { PAPER_BOT_IDS, paperBotSpec } from '../src/paper-bots.js';
import { chooseOpponent } from '../src/opponents.js';
import { runGame } from '../src/runner.js';
import { applyAction, observe } from '../src/engine.js';
import { compareFixedState } from '../src/fixed-state.js';
import { runtimeSourceDigest } from '../src/source-digest.js';
import { policySummary, renderBaselineReport } from './baseline-report.js';

const deals = Number(process.argv[2] ?? 3), repetitions = Number(process.argv[3] ?? 12);
if (!Number.isSafeInteger(deals) || deals < 1 || deals > 100 || !Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 100)
  throw new Error('Usage: npm run baseline:eval -- DEALS_PER_MATCHUP ROLLOUT_REPETITIONS (1–100 each)');
const directory = path.resolve('private/evaluations', `baselines-${randomUUID()}`);
await mkdir(path.join(directory,'replays'), { recursive: true, mode: 0o700 });
const ids = [...PAPER_BOT_IDS, 'engine'];
const kingdoms = [KINGDOMS.find(k => k.id === 'witching-hour'), KINGDOMS.find(k => k.id === 'first-game') ?? KINGDOMS[0]];
if (!kingdoms[0]) throw new Error('missing_kingdom');
const profiles = Object.fromEntries(ids.map(family => [family, family === 'engine'
  ? { family, duchyAt: 3, estateAt: 2, attackCopies: 1 } : { family }]));
const schedule = [];
for (const kingdom of kingdoms) for (let a=0; a<ids.length; a++) for (let b=a+1; b<ids.length; b++)
  for (let deal=0; deal<deals; deal++) {
    const seed = randomBytes(32).toString('hex'), pairId = randomUUID();
    for (const reversed of [false,true]) schedule.push({ id: randomUUID(), pairId, seed, kingdom,
      bots: reversed ? [ids[b],ids[a]] : [ids[a],ids[b]], first: 0 });
  }
const runnerHash = createHash('sha256');
for (const file of ['baseline-eval.js','baseline-report.js']) runnerHash.update(file).update(await readFile(new URL(file,import.meta.url)));
const privateManifest = { runnerDigest: runnerHash.digest('hex'), sourceDigest: await runtimeSourceDigest(), schedule,
  rolloutSeeds: Array.from({length:repetitions},()=>randomBytes(32).toString('hex')) };
await writeFile(path.join(directory,'manifest.json'), JSON.stringify(privateManifest), { mode: 0o600, flag: 'wx' });
const report = { mode: 'scripted_baseline_evaluation', sourceDigest: privateManifest.sourceDigest,
  createdAt: new Date().toISOString(), policySpecs: PAPER_BOT_IDS.map(paperBotSpec),
  kingdoms, scheduled: schedule.length, games: [], fixedStates: [], apiSpendUSD: 0,
  caveat: 'Fixed heuristic characterization only. No new LLM games, memory-learning result, or paper win-rate reproduction.' };
let selectedState = null;
for (const [index,item] of schedule.entries()) {
  const agents = item.bots.map(id => ({ name:id,style:id,memory:{} }));
  const played = await runGame(item.kingdom, item.first, agents, { seed:item.seed,
    policy: (view,events) => chooseOpponent(view,events,profiles[item.bots[view.you]]) });
  const r = played.review;
  await writeFile(path.join(directory,'replays',`${item.id}.json.gz`), gzipSync(JSON.stringify(played.privateReplay)), {mode:0o600,flag:'wx'});
  report.games.push({ id:item.id,pairId:item.pairId,kingdomId:item.kingdom.id,bots:item.bots,
    result:r.result,decisions:r.decisions,checks:r.checks,error:r.error });
  // Outcome-independent rule, applied to the first scheduled game only.
  if (index === 0) {
    const decision = r.trace.find(t => t.kind === 'buy' && t.turn >= 12 && t.observation.coins >= 5 && t.observation.decision.options.length >= 4);
    if (decision) {
      let state = structuredClone(played.privateReplay.initial);
      for (const entry of played.privateReplay.ledger.slice(0,decision.step)) state = (await applyAction(state,entry.actor,entry.request)).state;
      selectedState = { state,profiles:item.bots.map(id=>profiles[id]),sourceGame:item.id,step:decision.step };
      await writeFile(path.join(directory,'fixed-state.json'),JSON.stringify(selectedState),{mode:0o600,flag:'wx'});
    }
  }
  await writeFile(path.join(directory,'report.json'),JSON.stringify(report,null,2),{mode:0o600});
  if ((index+1)%20 === 0 || index+1 === schedule.length) console.log(JSON.stringify({completed:index+1,scheduled:schedule.length}));
}
if (selectedState) {
  const view = observe(selectedState.state,selectedState.state.pending.actor);
  const choices = ['Province','Gold','Witch','Smithy','Silver'];
  const candidates = [...choices.flatMap(c=>view.decision.options.filter(o=>o.card===c)),...view.decision.options.filter(o=>o.action==='end')].slice(0,5).map(o=>o.id);
  if (candidates.length >= 2) {
    const comparison = await compareFixedState(selectedState.state,{ candidates,seeds:privateManifest.rolloutSeeds,profiles:selectedState.profiles });
    report.fixedStates.push({...comparison,sourceGame:selectedState.sourceGame,step:selectedState.step});
  }
}
const scores = ids.map(id => policySummary(report.games,id));
report.summary = { games:report.games.length,completed:report.games.filter(g=>g.result.status==='completed').length,
  failed:report.games.filter(g=>g.result.status!=='completed').length,policies:scores,
  checked: report.games.every(g=>g.checks.conservation && g.checks.independentScore && g.checks.exactReplay),
  rolloutGames:report.fixedStates.reduce((n,s)=>n+s.outcomes.length,0) };
await writeFile(path.join(directory,'report.json'),JSON.stringify(report,null,2),{mode:0o600});
await writeFile(path.join(directory,'index.html'),renderBaselineReport(report),{mode:0o600,flag:'wx'});
console.log(JSON.stringify({directory,...report.summary},null,2));
if (report.summary.failed || !report.summary.checked || report.fixedStates.some(s => s.outcomes.some(o => o.status !== 'completed' || !Object.values(o.checks).every(Boolean)))) process.exitCode = 1;
