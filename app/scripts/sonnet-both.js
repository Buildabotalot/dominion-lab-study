// Parent controller for one aggregate allowance and two distinct inference ledgers.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {PrivateJournal} from "../src/private-journal.js";
import {runtimeSourceDigest} from "../src/source-digest.js";
import {SONNET,museAccess} from "../src/openrouter.js";
import {reasoningCases} from "./kingdom-reasoning.js";
import {checkpointNotes,digest,runProbes} from "./reasoning-probes.js";

const project=fileURLToPath(new URL("../../",import.meta.url)), root=path.join(project,"private/sonnet-50");
const configRead=(previous,e)=>{assert.equal(previous,null);return e;};
function run(script,args) {
  const proc=spawnSync(process.execPath,[path.join(project,"app/scripts",script),...args],{cwd:project,stdio:"inherit"});
  if(proc.error)throw proc.error;
  if(proc.status!==0)throw Error(script+" stopped; the saved attempt and allowance remain in place.");
}
async function inspect(dir) {
  try{return await PrivateJournal.inspect(dir,configRead);}
  catch(e){if(e.code==="ENOENT")return null;throw e;}
}
const [mode,capArg,...extra]=process.argv.slice(2);
assert.ok(["--status","--rehearse","--live"].includes(mode) && !extra.length, "Use --live for provider access or --rehearse to run offline.");
const live=mode==="--live", stage=live?"live":"rehearsal";
const games=path.join(root,stage), reasoning=path.join(root,stage+"-reasoning"), controller=path.join(root,stage+"-both");
if(mode==="--status"){
  run("sonnet-series.js",["--status"]);
  for (const label of ["live","rehearsal"]) {
    const parts=[];
    for(const checkpoint of [0,1,50]) {
      try {const r=JSON.parse(await readFile(path.join(root,label+"-reasoning","checkpoint-"+checkpoint+".json"),"utf8"));
        parts.push(r.rows.length+" at game "+checkpoint);}
      catch(e){if(e.code!=="ENOENT")throw e;}
    }
    console.log(label,"reasoning:",parts.join(", ")||"no completed batches");
  }
} else {
  if(capArg)assert.ok(live && /^--limit-usd=[1-9][0-9]*$/.test(capArg));
  const requested=capArg?Number(capArg.split("=")[1]):null;
  if(requested!==null)assert.ok(requested>=2 && requested<=50,"invalid combined run limit");
  if(live && (!process.env.OPENROUTER_API_KEY || !await museAccess(process.env.OPENROUTER_API_KEY,globalThis.fetch,SONNET)))
    throw Error("OpenRouter access unavailable. No paid request was submitted.");
  const lock=await PrivateJournal.open(controller,configRead,{recoverDeadLock:true});
  try{
    const total=lock.data?.totalUSD??(live?requested:0);
    assert.ok(Number.isSafeInteger(total) && (!live||total>=2),"supply --limit-usd on the first live launch");
    if(requested!==null)assert.equal(requested,total,"the combined ceiling is already frozen");
    const reasoningUSD=live?Math.min(5,Math.floor(total/2)):0;
    const seriesUSD=total-reasoningUSD;
    const scheduleDir=path.join(root,stage+"-schedule");
    if(!await inspect(scheduleDir)) {
      if(live) run("sonnet-series.js",["--prepare"]);
      else run("sonnet-series.js",["--rehearse","--through=1"]);
    }
    const schedule=await inspect(scheduleDir),commitment=digest(schedule);
    assert.equal(schedule.source,await runtimeSourceDigest());
    const sources=await Promise.all(["sonnet-series.js","kingdom-reasoning.js","reasoning-probes.js","sonnet-both.js"].map(f=>
      readFile(path.join(project,"app/scripts",f),"utf8")));
    assert.equal(schedule.runner,digest(sources[0]));
    const cases=await reasoningCases();
    const protocol=digest([commitment,sources.map(digest),cases]);
    const plan={stage,protocol,totalUSD:total,seriesUSD,reasoningUSD};
    if(lock.data)assert.deepEqual(lock.data,plan);
    // Bind the games' sublimit before the first reasoning request, even on separate CLI launches.
    const gameCtrl=await PrivateJournal.open(path.join(games,"controller"),configRead,{recoverDeadLock:true});
    try {
      const binding={commitment,stage,limitMicros:seriesUSD*1e6};
      if(gameCtrl.data)assert.deepEqual(gameCtrl.data,binding,"existing game allowance conflicts with combined budget");
      else await gameCtrl.commit(binding);
    } finally {await gameCtrl.close();}
    if(!lock.data)await lock.commit(plan);
    const probes=(checkpoint,notes)=>runProbes({directory:reasoning,cases,checkpoint,notes,stage,cap:reasoningUSD*1e6,salt:commitment,protocol});
    await probes(0,[]);
    for(const checkpoint of [1,50]) {
      run("sonnet-series.js",[mode,"--through="+checkpoint]);
      const notes=await checkpointNotes(games,checkpoint,stage,commitment,schedule.deals[checkpoint-1].id);
      await probes(checkpoint,notes);
    }
    run("sonnet-series.js",[mode]);
    run("sonnet-report.js",[stage]);
    console.log(stage,"both schedules complete.");
  } finally {await lock.close();}
}
