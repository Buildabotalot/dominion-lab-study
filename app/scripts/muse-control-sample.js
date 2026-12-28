import path from "node:path";
import {fileURLToPath} from "node:url";
import {readFile,writeFile} from "node:fs/promises";
import assert from "node:assert/strict";
import {StudyRunner} from "../src/study-runner.js";
import {auditStudy} from "./study-audit.js";
import {exportStudyReplays} from "./study-export.js";
const project=fileURLToPath(new URL("../../",import.meta.url));
process.chdir(project);
const [kingdom,out,...extra]=process.argv.slice(2);
if(!out || extra.length || !["witching-hour","garden-path","silver-lining"].includes(kingdom))
  throw Error("Supply a control kingdom and a private output directory.");
const root=path.resolve(out);
if(!root.startsWith(path.resolve("private")+path.sep))throw Error("Use a private output directory.");
const dir=path.join(root,kingdom);
const config=JSON.parse(await readFile(new URL("../../experiments/muse-probes.example.json",import.meta.url)));
const notebook={version:"notebook-1", model:config.study.models[0], files:{"strategy.txt":"Check the supply before your opening buy."},
  source:{kind:"synthetic_fixture",id:"scale-negative-control",game:1,limitations:"Predetermined text for a scripted player that ignores the notebook."}};
const runner=await StudyRunner.open(dir,{...config.study,kingdomId:kingdom,notebook});
let r;
try {
  do { const step=await runner.step(); r=runner.report();
    if(step.status==="paused")throw Error(r.error); console.log(kingdom,r.attempts.length);
  } while(r.status!=="finished");
} finally {await runner.close();}
await writeFile(path.join(dir,"report.json"),JSON.stringify(r),{mode:0o600});
const audit=await auditStudy(dir,path.join(root,"audits"));
const pairs = new Map(), seats = [], turns=[];
const record = { wins: 0, draws: 0, losses: 0 };
for(const [i,row] of r.schedule.schedule.entries()){
  const a=r.attempts[i];
  assert.equal(a.id,row.id);assert.equal(a.result.status,"completed");assert.ok(Object.values(a.checks).every(Boolean));
  assert.equal(a.memoryReadsBySeat[row.learnerSeat],0);
  if(pairs.has(row.pairId))assert.deepEqual(a.result,pairs.get(row.pairId));
  else {pairs.set(row.pairId,a.result);seats.push(row.learnerSeat);}
  if (row.preparation === "fresh") {
    if (a.result.winners.length === 2) record.draws++;
    else if (a.result.winners.includes(row.learnerSeat)) record.wins++;
    else record.losses++;
  }
  turns.push(a.result.turns.reduce((x,y)=>x+y,0));
}
assert.equal(pairs.size,6);assert.equal(audit.summary.auditedPairs,6);
const archive=await exportStudyReplays(dir,r,path.resolve("private/runtime/runs"));
const output={kingdom,source:r.inferenceSource,games:turns.length,uniqueDeals:pairs.size,...record,pairs:pairs.size,identicalResults:pairs.size,learnerStarts:seats.filter(x=>x===0).length,
  totalPlayerTurns:turns.reduce((x,y)=>x+y,0),minTurns:Math.min(...turns),maxTurns:Math.max(...turns),
  calls:audit.summary.reservedCalls,settled:audit.summary.settledCalls,rejected:audit.summary.rejectedCalls,studyId:archive.id,trace:audit.output,apiSpendUSD:r.apiSpendUSD};
await writeFile(path.join(dir,"sample.json"),JSON.stringify(output,null,2)+"\n",{mode:0o600});
