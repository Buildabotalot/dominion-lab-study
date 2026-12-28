import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { PrivateJournal } from "../src/private-journal.js";
import { analyzeStudy, matchPoints, publicSchedule } from "../src/study.js";
import { auditAttempt, equalData, firstDifference } from "./matched-trajectories.js";

const arms = ["live_experienced","fresh"];
const mean = values => values.length ? values.reduce((sum,n)=>sum+n,0)/values.length : null;
const average = (rows, key) => mean(rows.map(r=>r[key]).filter(Number.isFinite));
const format = n => n == null ? "n/a" : n.toFixed(2);
const json = (dir, name) => readFile(path.join(dir,name),"utf8").then(JSON.parse);
async function save(dir,name,value) {
  const target = path.join(dir,name), tmp = target + "." + process.pid + ".tmp";
  await writeFile(tmp,value,{mode:0o600});
  await rename(tmp,target);
}

export function cohort(pairs) {
  const complete = pairs.filter(p => arms.every(a=>Number.isFinite(p[a].win)));
  const delta = p => p.live_experienced.win - p.fresh.win;
  return {scheduled:pairs.length, completed:complete.length, effect:mean(complete.map(delta)),
    memoryOnly:complete.filter(p=>delta(p)===1).length, freshOnly:complete.filter(p=>delta(p)===-1).length,
    bounds:[mean(pairs.map(p=>(p.live_experienced.win ?? 0)-(p.fresh.win ?? 1))),
      mean(pairs.map(p=>(p.live_experienced.win ?? 1)-(p.fresh.win ?? 0)))],
    arms:Object.fromEntries(arms.map(arm=>{
      const rows = pairs.map(p=>p[arm]), boards = rows.filter(r=>Number.isFinite(r.win)), audited = rows.filter(r=>r.metrics);
      const sum = key => audited.reduce((total,r)=>total+r.metrics[key],0);
      return [arm,{boards:boards.length, wins:boards.filter(r=>r.outcome==="win").length,
        draws:boards.filter(r=>r.outcome==="draw").length, losses:boards.filter(r=>r.outcome==="loss").length,
        forfeits:rows.filter(r=>r.outcome==="protocol_forfeit").length, pending:rows.filter(r=>r.outcome==="pending").length,
        other:rows.filter(r=>!Number.isFinite(r.win) && !["pending","protocol_forfeit"].includes(r.outcome)).length,
        meanOwnTurns:average(boards,"ownTurns"), meanMargin:average(boards,"margin"),
        meanFirstProvince:average(boards.map(r=>r.metrics),"firstProvinceBuyTurn"),
        provinceGames:boards.filter(r=>r.metrics.firstProvinceBuyTurn!==null).length,
        decisions:sum("learnerDecisions"), retrievals:sum("textRetrievals"), playingRetrievals:sum("playingRetrievals"),
        priorPlayingRetrievals:sum("priorPlayingRetrievals"), decisionsAfterRead:sum("choicesAfterRetrieval"),
        annotations:sum("annotatedDecisions"), inputTokens:sum("inputTokens"), outputTokens:sum("outputTokens")}];
    }))};
}

export async function analyzeMatched(dir, cache=new Map()) {
  const report = await json(dir,"report.json"), n = report.attempts.length;
  assert.equal(report.schedule.design,"matched_win_series");
  const recorded = await PrivateJournal.inspect(dir,(data,event)=>{
    if (event.type==="init") return {init:event,completed:[]};
    if (event.type==="completed" && data.completed.length<n) data.completed.push(event);
    return data;
  });
  const {init,completed} = recorded, {manifest,provenance} = init;
  equalData(report.provenance, provenance, "study provenance mismatch");
  equalData(report.schedule, publicSchedule(manifest), "public schedule mismatch");
  equalData(report.attempts, completed.map(e=>e.attempt), "reported attempts differ from journal prefix");
  equalData(report.analysis, analyzeStudy(manifest,report.attempts), "reported paired outcomes changed");
  const amendment = provenance.menuAmendment?.afterAttempts ?? 0;
  assert.ok(Number.isInteger(amendment) && amendment>=0 && amendment%2===0 && amendment<=manifest.schedule.length);
  const pairs = [], evidence = [];
  let parent, atoms = {};
  for (const [i,row] of manifest.schedule.entries()) {
    const index = Math.floor(i/2), arm = row.preparation, event = completed[i];
    if (i%2===0) { pairs.push({number:index+1, id:row.pairId, amended:i>=amendment, learnerFirst:row.first===row.learnerSeat}); atoms={}; }
    const pair = pairs[index];
    assert.equal(pair.id,row.pairId);
    assert.equal(pair.learnerFirst,index%2===0);
    assert.ok(arms.includes(arm) && !pair[arm]);
    const r = {game:i+1,id:row.id,win:null,outcome:event?.attempt.runtimeStatus ?? "pending"};
    pair[arm] = r;
    if (!event) continue;
    assert.equal(event.attempt.id,row.id);
    if (r.outcome==="blocked_by_learning_failure") continue;
    const audit = cache.get(row.id) ?? await auditAttempt(dir,init,row,event,parent,i>=amendment);
    cache.set(row.id,audit);
    if (event.checkpoint) parent=event.checkpoint;
    atoms[arm] = audit.atoms;
    r.metrics = audit.metrics;
    evidence.push({game:i+1, pair:pair.number, arm, actions:audit.actions});
    const result = event.attempt.result, points = matchPoints(result,row.learnerSeat);
    if (points!==null) {
      r.win=Number(points===1);
      r.outcome=["loss","draw","win"][points*2];
      r.ownTurns=result.turns[row.learnerSeat];
      r.margin=result.scores[row.learnerSeat]-result.scores[1-row.learnerSeat];
    }
    if (atoms.fresh && atoms.live_experienced) pair.firstDifference=firstDifference(atoms.live_experienced,atoms.fresh);
  }
  const primary = pairs.filter(p=>p.amended), blocks=[];
  for(let i=0;i<primary.length;i+=10) {
    const group=primary.slice(i,i+10);
    blocks.push({from:group[0].number,to:group.at(-1).number,...cohort(group)});
  }
  const metrics=pairs.flatMap(p=>arms.map(a=>p[a].metrics).filter(Boolean));
  return {evidence, report:{studyId:provenance.studyId,model:manifest.schedule[0].model,
    kingdom:manifest.kingdom.id, inferenceSource:init.execution.inferenceSource, status:report.status, recorded:n,
    scheduled:manifest.schedule.length, costUpperUSD:report.costUpperUSD, capUSD:report.allowanceUSD,
    amendmentAfterAttempts:amendment, auditedGames:metrics.length, atomicActions:metrics.reduce((s,m)=>s+m.atomicActions,0),
    learnerMenuPicks:metrics.reduce((s,m)=>s+m.menuPicks,0), rejectedCalls:metrics.reduce((s,m)=>s+m.rejected,0),
    primary:cohort(primary), pilot:cohort(pairs.filter(p=>!p.amended)), blocks, pairs}};
}

export function markdown(r) {
  const c=r.primary;
  const lines=["# Dominion matched-game results","",
    r.model+" on "+r.kingdom+" · "+r.recorded+"/"+r.scheduled+" attempts recorded · "+r.status+".","",
    "## Did continuing context win more games?","",
    "Across "+c.completed+" completed matched deals, continuing Muse won "+c.memoryOnly+" deals on which reset Muse did not win. Reset Muse alone won "+c.freshOnly+". Paired difference in outright wins: "+format(c.effect===null ? null : c.effect*100)+" percentage points. Bounds including all "+c.scheduled+" scheduled deals: "+c.bounds.map(n=>format(n===null ? null : n*100)).join(" to ")+" points. Bounds describe missing boards.","",
    "| Condition | Wins | Draws | Losses | Forfeits | Pending | Other | Mean own turns | Mean VP margin |","|---|---:|---:|---:|---:|---:|---:|---:|---:|"];
  for(const arm of arms) { const a=c.arms[arm];lines.push("| "+[arm,a.wins,a.draws,a.losses,a.forfeits,a.pending,a.other,format(a.meanOwnTurns),format(a.meanMargin)].join(" | ")+" |"); }
  lines.push("","## How did play and memory use change?","",
    "| Condition | Learner moves | Moves with notes | In-play reads returning text | In-play reads of inherited text | Moves following retrieval | Mean first Province buy (own turn) | Boards buying Province / boards |",
    "|---|---:|---:|---:|---:|---:|---:|---:|");
  for(const arm of arms) {const a=c.arms[arm];lines.push("| "+[arm,a.decisions,a.annotations,a.playingRetrievals,a.priorPlayingRetrievals,a.decisionsAfterRead,format(a.meanFirstProvince),a.provinceGames+" / "+a.boards].join(" | ")+" |");}
  lines.push("","A continuing player also inherits conversation items and its own compaction summaries. Explicit retrieval counts measure only successful notebook calls. Turn notes are the model’s visible explanations.","",
    "| Deal numbers | Complete pairs | Continuing-only wins | Reset-only wins | Win difference (pp) |","|---|---:|---:|---:|---:|");
  for(const b of r.blocks) lines.push("| "+[b.from+"–"+b.to,b.completed,b.memoryOnly,b.freshOnly,format(b.effect===null ? null : b.effect*100)].join(" | ")+" |");
  lines.push("","### First different choices at matched positions","","| Deal | Global turn | Actor | Decision | Continuing choice | Reset choice |","|---|---:|---|---|---|---|");
  for(const p of r.pairs.filter(p=>p.amended && p.firstDifference)) {
    const d=p.firstDifference;
    const learnerSeat=p.learnerFirst?0:1;
    lines.push("| "+[p.number,d.turn??"n/a",d.kind?(d.actor===learnerSeat?"Muse":"Opponent"):"n/a",d.kind??d.end,
      d.memory?.join(", ")||"n/a",d.fresh?.join(", ")||"n/a"].join(" | ")+" |");
  }
  lines.push("","## Validation and scope","",
    r.auditedGames+" game journals replayed, "+r.atomicActions+" accepted atomic actions, "+r.learnerMenuPicks+" strict learner menu selections verified. "+r.rejectedCalls+" rejected replies or dispatches checked for an unchanged board. Settled study cost ceiling at snapshot: $"+r.costUpperUSD.toFixed(4)+" (run cap $"+r.capUSD.toFixed(2)+").","",
    "The original "+r.amendmentAfterAttempts+" pre-amendment slots are retained separately in the JSON ledger. One continuing history, one kingdom and one fixed opponent support a descriptive comparison. A change in play can also reflect sampling variation.","",
    "The companion results.json includes each arm’s openings, buys, turn counts, usage, memory metrics, and each paired first divergence. decisions.jsonl links learner choices, menus, notebook version references and visible notes by game and step.","");
  return lines.join("\n");
}

export async function publishSnapshot(dir,cache) {
  const {report,evidence}=await analyzeMatched(dir,cache), out=path.join(dir,"analysis");
  await mkdir(out,{recursive:true,mode:0o700});
  await save(out,"decisions.jsonl",evidence.flatMap(g=>g.actions.map(action=>JSON.stringify({game:g.game,pair:g.pair,arm:g.arm,...action}))).join("\n")+"\n");
  await save(out,"results.json",JSON.stringify(report,null,2)+"\n");
  await save(out,"REPORT.md",markdown(report));
  return report;
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [directory,flag]=process.argv.slice(2);
  if (!directory || (flag && flag!=="--watch")) throw Error("Supply a study directory and optional --watch");
  const dir=path.resolve(directory), watch=flag==="--watch", cache=new Map();
  let last="";
  do {
    const meta=await json(dir,"report.json"), key=meta.status+"/"+meta.attempts.length;
    if (key!==last) {
      if(meta.status==="finished") cache.clear();
      try {
        const r=await publishSnapshot(dir,cache);
        last=r.status+"/"+r.recorded;
        console.log(new Date().toISOString(),last,r.atomicActions+" accepted actions verified");
        if(!watch || r.status==="finished" || r.status==="paused") break;
      } catch(error) {
        if(!watch || error.message!=="incomplete_journal") throw error;
      }
    }
    if(watch) await sleep(30000);
  } while(watch);
}
