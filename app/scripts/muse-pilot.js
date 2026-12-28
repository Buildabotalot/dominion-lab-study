import { args, requireLive } from "./live-mode.js";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {existsSync} from "node:fs";
import {readFile,writeFile,rename,link,unlink} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import assert from "node:assert/strict";
import {StudyRunner} from "../src/study-runner.js";
import {liveStudyConfig} from "../src/live-study-config.js";
import {pilotCheck,verifyFreeze} from "./pilot-check.js";
import {exportStudyReplays} from "./study-export.js";
import {auditStudy} from "./study-audit.js";

import {runCompatibilityGame} from "./compatibility-game.js";
import {museAccess, MUSE} from "../src/openrouter.js";

const project=fileURLToPath(new URL("../../",import.meta.url));
process.chdir(project);
const [mode="--plan",dir,...extra]=args;
if(mode==="--run") requireLive("use --plan");
if (!["--plan","--run"].includes(mode) || extra.length || (mode==="--run" && !dir))
  throw Error("Use --plan or --live --run private/PILOT_DIRECTORY.");
const root=dir ? path.resolve(dir) : path.join(project,"experiments");
if(dir && !root.startsWith(path.resolve("private")+path.sep)) throw Error("Choose a directory under private/.");
const loadStage=async name=>liveStudyConfig(JSON.parse(await readFile(path.join(root,dir ? name+".json" : "muse-"+name+".example.json"),"utf8")));
const [compatibility,training,probes]=await Promise.all(["compatibility","training","probes"].map(loadStage));
const stages=[compatibility,training,probes];
for(const stage of stages) assert.deepEqual(stage.study.models,[MUSE]);
assert.equal(compatibility.study.design,"learning");assert.equal(compatibility.study.learningGames,1);
assert.equal(training.study.design,"learning");assert.equal(training.study.lineages,1);
assert.equal(probes.study.design,"notebook_transfer");
const learningCount=training.study.learningGames, probeCount=2*probes.study.probePairs;
const allowance=stages.reduce((total,stage)=>total+stage.runtime.limitMicros,0);
console.log("1 compatibility game,",learningCount,"training games,",probeCount,"probe games; total allowance $"+(allowance/1e6).toFixed(2));
if(mode==="--plan")process.exit(0);
for(const stage of stages) if(!stage.runtime.paidExecution || !stage.runtime.environmentReviewed || stage.runtime.limitMicros<=0)
  throw Error("Review and fund each private manifest before running.");
const json=async file=>JSON.parse(await readFile(file,"utf8"));

function script(file,args=[]){
  const result=spawnSync(process.execPath,[file,...args],{cwd:project,stdio:"inherit"});
  if(result.error || result.status!==0)throw Error("Stage stopped: "+path.basename(file));
}
async function saveReport(dir,report) {
  const target=path.join(dir,"report.json"),temp=target+"."+randomUUID();
  await writeFile(temp,JSON.stringify(report),{mode:0o600,flag:"wx"});
  await rename(temp,target);
}
async function freezeFile(name,value) {
  const target=path.join(root,name),temp=target+"."+randomUUID();
  await writeFile(temp,JSON.stringify(value),{mode:0o600,flag:"wx"});
  try {await link(temp,target);} catch(e){if(e.code!=="EEXIST")throw e;} finally{await unlink(temp);}
  const saved=await json(target);
  assert.deepEqual(saved,JSON.parse(JSON.stringify(value)),"Frozen artifact changed: "+name);
  return saved;
}
async function study(dir,manifest,target,extra={}) {
  const runner=await StudyRunner.openLive(dir,{manifest,apiKey:process.env.OPENROUTER_API_KEY,
    resumeOnly:existsSync(path.join(dir,"events.jsonl")),...extra});
  try {
    let report=runner.report();
    while(report.attempts.length<target && report.status!=="paused"){
      if(manifest.study.design==="learning" && report.attempts.some(a=>a.result.status!=="completed")) break;
      const step=await runner.step();
      report=runner.report();await saveReport(dir,report);
      console.log(path.basename(dir),report.attempts.length+"/"+target,step.status,"accounting ceiling $"+report.costUpperUSD.toFixed(4));
      if(step.status==="paused")break;
    }
    await saveReport(dir,report);
    await exportStudyReplays(dir,report,path.join(project,"private/runtime/runs"));
    if(report.attempts.length!==target || report.status==="paused")throw Error("Stage incomplete: "+(report.error??path.basename(dir)));
    return report;
  } finally {await runner.close();}
}
if(!process.env.OPENROUTER_API_KEY)throw Error("Set OPENROUTER_API_KEY for live use.");
if(!await museAccess(process.env.OPENROUTER_API_KEY)) throw Error("OpenRouter access check failed");
for(const stage of stages)stage.runtime.accessVerified=true;
const compatibilityDir=path.join(root,"compatibility-study");
const result=await runCompatibilityGame(compatibilityDir,{manifest:compatibility,apiKey:process.env.OPENROUTER_API_KEY});
await exportStudyReplays(compatibilityDir,await json(path.join(compatibilityDir,"report.json")),path.join(project,"private/runtime/runs"));
if(!result.completed || result.reservedUSD!==0 || result.inferenceSource!=="remote_api" || result.returnedModel!==MUSE ||
    !["exactReplay","independentScore","conservation"].every(k=>result.checks?.[k])) throw Error("Compatibility checkpoint did not pass.");
const trainingDir=path.join(root,"training-study"),probeDir=path.join(root,"probe-study");
await study(trainingDir,training,learningCount);
const checkpoint=await StudyRunner.trainingCheckpoint(trainingDir);
assert.equal(checkpoint.receipt.inferenceSource,"remote_api");assert.equal(checkpoint.receipt.completedGames,learningCount);
const notebook=await freezeFile("trained-notebook.json",checkpoint.notebook);
if(!Object.values(notebook.files).some(v=>v.trim())) {
  console.log("The final notebook contains no nonblank text. Training is recorded. Paired probes were not started.");
  process.exit(0);
}
const check=await pilotCheck(probes,notebook,{apiKey:process.env.OPENROUTER_API_KEY});
assert.equal(check.blockers.length,0);
verifyFreeze(await freezeFile("probe-freeze.json",{version:"notebook-pilot-freeze-1",design:check.design,designDigest:check.designDigest}),check);
await study(probeDir,probes,probeCount,{notebook,trainingDirectory:trainingDir});
script(path.join(project,"app/scripts/study-analysis.js"),["--study",probeDir]);
const audit=await auditStudy(probeDir,path.join(root,"audits"));
console.log("Private paired audit:",audit.output);
