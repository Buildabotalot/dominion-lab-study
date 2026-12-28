// Offline companion to the matched-series audit. It never opens a player transport.
import { readFile, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { analyzeMatched } from "./matched-analysis.js";

const arms = ["live_experienced","fresh"];
const fields = ["province","vp15","win"];
const mean = xs => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : null;
const fmt = x => x === null ? "n/a" : x.toFixed(1);
function values(row) {
  return {province:row.metrics?.firstProvinceBuyTurn ?? null, vp15:row.metrics?.first15VPTurn ?? null,
    win:row.outcome === "win" ? row.ownTurns : null};
}

export function milestoneGroup(pairs) {
  const summary = {};
  for (const arm of arms) {
    const rows = pairs.map(p=>p[arm]).filter(r=>r.metrics);
    const boards = rows.filter(r=>Number.isFinite(r.win));
    const byField = {};
    for (const key of fields) {
      const hits = rows.map(r=>values(r)[key]).filter(Number.isFinite);
      const boardHits = boards.map(r=>values(r)[key]).filter(Number.isFinite);
      byField[key] = {hits:hits.length, mean:mean(hits), boardHits:boardHits.length, boardMean:mean(boardHits)};
    }
    summary[arm] = {attempts:rows.length, boards:boards.length,
      forfeits:rows.filter(r=>r.outcome==="protocol_forfeit").length, ...byField};
  }
  const matched = pairs.filter(p=>arms.every(a=>p[a].metrics));
  summary.pairs = matched.length;
  summary.contrasts = Object.fromEntries(fields.map(key=>{
    const diffs = [], boardDiffs = [];
    let memoryOnly=0, resetOnly=0;
    for (const p of matched) {
      const m=values(p.live_experienced)[key], f=values(p.fresh)[key];
      if (m !== null && f !== null) {
        diffs.push(m-f);
        if (arms.every(a=>Number.isFinite(p[a].win))) boardDiffs.push(m-f);
      } else if (m !== null) memoryOnly++;
      else if (f !== null) resetOnly++;
    }
    return [key,{bothHit:diffs.length, memoryOnly, resetOnly, neither:matched.length-diffs.length-memoryOnly-resetOnly,
      meanTurnDifference:mean(diffs), completedBothHit:boardDiffs.length, completedMeanDifference:mean(boardDiffs)}];
  }));
  return summary;
}

export function milestoneReport(snapshot) {
  const pairs=snapshot.pairs.filter(p=>p.amended);
  const blocks=[];
  for (let start=1;start<=snapshot.pairs.length;start+=10) {
    const end=Math.min(start+9,snapshot.pairs.length);
    blocks.push({start,end,...milestoneGroup(pairs.filter(p=>p.number>=start && p.number<=end))});
  }
  const games=snapshot.pairs.flatMap(p=>arms.map(arm=>{
    const r=p[arm];
    return {deal:p.number,attempt:r.game,arm,primary:p.amended,outcome:r.outcome,ownTurns:r.ownTurns??null,...values(r)};
  })).sort((a,b)=>a.attempt-b.attempt);
  return {recorded:snapshot.recorded,scheduled:snapshot.scheduled,status:snapshot.status,primary:milestoneGroup(pairs),blocks,games};
}

function render(r) {
  const lines=["# Muse milestone tracker","",r.recorded+"/"+r.scheduled+" attempts recorded. Each deal is one game per arm. Deal 1 used the earlier interface and is excluded from summaries.","",
    "| Arm | Attempts | Boards | Forfeits | First Province | First 15 VP | Outright win |",
    "|---|---:|---:|---:|---:|---:|---:|"];
  const cell = (x,total) => fmt(x.mean)+" ("+x.hits+"/"+total+")";
  for(const arm of arms){const a=r.primary[arm];lines.push("| "+[arm,a.attempts,a.boards,a.forfeits,...fields.map(k=>cell(a[k],a.attempts))].join(" | ")+" |");}
  lines.push("","Cells show mean own turn among observed hits, then hits / audited attempts. An early forfeit preserves milestones already reached. An unobserved milestone on a forfeit has unknown hypothetical timing. Winning time uses the learner’s completed turns at the official result.","",
    "## Same-deal comparison","",r.primary.pairs+" deals have both attempts recorded. Negative turn differences favor continuing memory.","",
    "| Milestone | Both hit | Memory only | Reset only | Neither observed | Mean memory − reset turns, both hit | Both completed and hit | Mean difference on completed boards |",
    "|---|---:|---:|---:|---:|---:|---:|");
  for(const k of fields){const d=r.primary.contrasts[k];lines.push("| "+[k,d.bothHit,d.memoryOnly,d.resetOnly,d.neither,fmt(d.meanTurnDifference),d.completedBothHit,fmt(d.completedMeanDifference)].join(" | ")+" |");}
  lines.push("","## Experience windows","","| Own games | Arm | Attempts | Wins | Forfeits | First Province | First 15 VP | Win turn |","|---|---|---:|---:|---:|---:|---:|---:|");
  for(const b of r.blocks)for(const arm of arms){const a=b[arm];if(a.attempts)lines.push("| "+[b.start+"–"+b.end,arm,a.attempts,a.win.hits,a.forfeits,...fields.map(k=>cell(a[k],a.attempts))].join(" | ")+" |");}
  lines.push("","## Game ledger","","| Overall attempt | Own game | Arm | Outcome | First Province buy | First ≥15 VP | Own turns at finish |","|---:|---:|---|---|---:|---:|---:|");
  for(const g of r.games.filter(g=>g.outcome!=="pending"))lines.push("| "+[g.attempt,g.deal,g.arm,g.outcome,g.province??"n/a",g.vp15??"n/a",g.ownTurns??"n/a"].join(" | ")+" |");
  lines.push("","VP is checked after each accepted atomic action and the first crossing survives any later decline. An opponent-turn crossing uses the learner’s most recent own turn. These exploratory milestones were added during collection and are available only to the researcher.","");
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [study,flag]=process.argv.slice(2);
  if(!study || (flag && flag!=="--watch")) throw Error("Supply a matched study directory and optional --watch");
  const dir=path.resolve(study), dest=path.join(dir,"analysis"), cache=new Map();
  await mkdir(dest,{recursive:true,mode:0o700});
  let last="";
  do {
    const current=JSON.parse(await readFile(path.join(dir,"report.json"),"utf8"));
    if(last!==current.status+"/"+current.attempts.length) {
      if(current.status==="finished") cache.clear();
      try {
        const r=milestoneReport((await analyzeMatched(dir,cache)).report);
        for (const [file,data] of [["milestones.json",JSON.stringify(r,null,2)+"\n"],["MILESTONES.md",render(r)]]) {
          const target=path.join(dest,file), tmp=target+"."+process.pid+".tmp";
          await writeFile(tmp,data,{mode:0o600});
          await rename(tmp,target);
        }
        last=r.status+"/"+r.recorded;
        console.log(new Date().toISOString(),last);
        if(r.status==="finished" || r.status==="paused")break;
      } catch(error) { if(!flag || error.message!=="incomplete_journal")throw error; }
    }
    if(flag)await sleep(30000);
  } while(flag);
}
