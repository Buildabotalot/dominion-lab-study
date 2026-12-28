import { readFile, rename, writeFile } from "node:fs/promises";
import { ModelRuntime } from "../src/model-runtime.js";
import { runtimeSourceDigest } from "../src/source-digest.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";
import { firstDifference, replayDecisions } from "./matched-trajectories.js";

export function pairedTable(records, seat) {
  const arm = ["A","B"][seat];
  return Array.from({length:5}, (_,i) => {
    const contrasts = [0,1].map(first => {
      const point = treatment => records.find(r => r.status==="finished" && r.deal===50+i &&
        r.phase==="probe" && r.first===first && r.arm===treatment)?.seats[seat].points;
      const experienced=point(arm), fresh=point("fresh");
      return {value: experienced!=null && fresh!=null ? experienced-fresh : null,
        low: (experienced ?? 0)-(fresh ?? 1), high: (experienced ?? 1)-(fresh ?? 0)};
    });
    return {deal:i+1, contrasts, mean: contrasts.every(c=>c.value!==null) ? (contrasts[0].value+contrasts[1].value)/2 : null};
  });
}
const fmt = value => Number.isFinite(value) ? value.toFixed(2) : "n/a";
const mean = xs => xs.length ? xs.reduce((a,b)=>a+b)/xs.length : null;
const openingTests = [
  {card:"Gardens", complement:"Workshop", coins:4},
  {card:"Smithy", complement:"Village", coins:4},
  {card:"Witch", complement:"Moat", coins:5},
];

export function openingOpportunities(trace, kingdom) {
  const rows=[];
  for (const move of trace) {
    const {observation, actor} = move;
    if (move.kind!=="buy" || observation.players[actor].turns>=2) continue;
    for (const spec of openingTests) {
      if (observation.coins!==spec.coins || !observation.decision.options.some(o=>o.card===spec.card)) continue;
      rows.push({...spec, actor, present:kingdom.includes(spec.complement), bought:move.choices.includes(spec.card)});
    }
  }
  return rows;
}

async function trainingTraces(records, dir, stage) {
  const digest=await runtimeSourceDigest(), denominators=new Map(), excerpts=[];
  for(const [index,game] of records.entries()) {
    if (game.phase!=="training" || game.status!=="finished") continue;
    const number=game.deal+1, window=number<=10?"early":number>=41?"late":null;
    const sample=stage==="live" && [1,10,25,50].includes(number);
    if (!window && !sample) continue;
    const state=await ModelRuntime.inspect(path.join(dir,"game-"+String(index+1).padStart(2,"0")),digest);
    assert.equal(state.status,"finished");
    assert.deepEqual(state.kingdom.cards,game.cards);
    if (window) for (const row of openingOpportunities(state.trace,game.cards)) {
      const key=[row.actor,row.card,row.present,window].join("/");
      const count=denominators.get(key) ?? {available:0,bought:0};
      count.available++; count.bought+=Number(row.bought);
      denominators.set(key,count);
    }
    if (sample) for (const seat of [0,1]) {
      const decision=state.trace.find(d=>d.actor===seat && d.kind==="buy" && d.observation.players[seat].turns<2 &&
        d.decisionNotes.some(n=>n.source==="assistant_text"));
      const note=decision?.decisionNotes.find(n=>n.source==="assistant_text");
      excerpts.push({game:number,seat,coins:decision?.observation.coins,labels:decision?.choices,text:note?.text});
    }
  }
  const tally=(key)=>{const r=denominators.get(key);return r?r.bought+"/"+r.available:"0/0";};
  const lines=["","## Opening buys with and without a companion card","",
    "Each denominator counts a first- or second-turn buy decision with the exact coin total shown and the focal card offered. An empty cell (0/0) means the seat had no eligible decision. Other cards and opponents’ actions can also affect the choice.","",
    "| Seat | Buy | Coins | Companion in kingdom | Games 1–10 | Games 41–50 |",
    "|---|---|---:|---|---:|---:|"];
  for (const seat of [0,1]) for (const spec of openingTests) for (const present of [true,false]) {
    const prefix=[seat,spec.card,present].join("/");
    lines.push("| "+[["A","B"][seat],spec.card,spec.coins,spec.complement+(present?" present":" absent"),tally(prefix+"/early"),tally(prefix+"/late")].join(" | ")+" |");
  }
  return {lines, excerpts};
}

// Only a shared prefix lets us compare choices from the same observed game state.
export function compareProbeActions(experienced, fresh, focalSeat) {
  assert.deepEqual(experienced.initial, fresh.initial, "probe setup mismatch");
  const diff = firstDifference(experienced.atoms, fresh.atoms);
  if (diff.end) {
    assert.equal(diff.end, "identical", "completed games have unmatched ledger lengths");
    return {commonActions: diff.commonActions, identical: true};
  }
  function describe(game, step, choices) {
    const decision = game.trace[step];
    assert.equal(decision.actor, diff.actor);
    return {choices, playAllTreasures: decision.macro,
      reads: decision.memoryReads.map(({name,version})=>({name,version})),
      annotations: decision.decisionNotes.filter(n=>n.source==="assistant_text").map(n=>n.text)};
  }
  return {commonActions: diff.commonActions, identical: false, sameLabels: diff.sameLabels,
    focalActed: diff.actor===focalSeat, turn: diff.turn, kind: diff.kind,
    retainedGame: describe(experienced,diff.memoryStep,diff.memory),
    freshGame: describe(fresh,diff.freshStep,diff.fresh)};
}

async function probeComparisons(records, directory, stage) {
  const digest=await runtimeSourceDigest(), comparisons=[];
  async function loadGame(g) {
    const dir=path.join(directory,"game-"+String(records.indexOf(g)+1).padStart(2,"0"));
    const state=await ModelRuntime.inspect(dir,digest);
    assert.equal(state.status,"finished");
    const expected=stage==="live" ? "remote_api" : "scripted_mock";
    assert.deepEqual(state.config.transportSources,[expected,expected]);
    assert.deepEqual(state.kingdom.cards,g.cards);
    assert.equal(state.first,g.first);
    assert.equal(state.config.runId.split("/").at(-1),String(records.indexOf(g)));
    const {atoms}=await replayDecisions(state.initial,state.game.ledger,state.trace);
    return {initial:state.initial, atoms, trace:state.trace};
  }
  const finished=records.filter(g=>g.phase==="probe" && g.status==="finished");
  for(const baseline of finished.filter(g=>g.arm==="fresh")) {
    const matches=finished.filter(g=>g.deal===baseline.deal && g.first===baseline.first && g.arm!=="fresh");
    if (!matches.length) continue;
    const control=await loadGame(baseline);
    for(const g of matches) {
      const actions=compareProbeActions(await loadGame(g),control,g.arm==="A" ? 0 : 1);
      comparisons.push({deal:g.deal-49, first:g.first, checkpoint:g.arm, ...actions});
    }
  }
  return comparisons.sort((a,b)=>a.deal-b.deal || a.first-b.first || a.checkpoint.localeCompare(b.checkpoint));
}

async function main() {
  const [stage] = process.argv.slice(2);
  assert.ok(["live","rehearsal"].includes(stage),"choose live or rehearsal");
  const dir=fileURLToPath(new URL("../../private/sonnet-50/"+stage+"/",import.meta.url));
  const report=JSON.parse(await readFile(path.join(dir,"results.json"),"utf8"));
  const {records,analysis}=report;
  const held=records.filter(g=>g.status==="finished" && g.phase==="probe").length;
  const lines=["# Dominion memory transfer pilot","","Execution mode: "+(stage==="live"?"OpenRouter Sonnet":"free scripted rehearsal")+".",
    "",analysis.trainingGames+"/50 training games and "+held+"/30 probe games completed. The latest recorded attempt is "+records.at(-1)?.status+".",
    "Recorded upper cost $"+(report.spentUpperMicros/1e6).toFixed(4)+".","","## Held-out match points","",
    "| Checkpoint | Fully matched deals | Retained minus fresh on complete deals | Bounds over five scheduled deals |",
    "|---|---:|---:|---:|"];
  for(const seat of [0,1]){
    const table=pairedTable(records,seat), complete=table.filter(d=>d.mean!==null);
    const starts=table.flatMap(d=>d.contrasts);
    lines.push("| "+["A","B"][seat]+" | "+complete.length+"/5 | "+fmt(mean(complete.map(d=>d.mean)))+" | "+fmt(mean(starts.map(x=>x.low)))+" to "+fmt(mean(starts.map(x=>x.high)))+" |");
  }
  lines.push("","Each deal averages both starting players. Bounds assign outstanding match points every possible value. Both checkpoints share one acquisition history and the same fresh controls.","","## Acquisition by training window","",
    "| Games | Seat | Match points | Mean own turns | Province reached / games, mean turn | 15 VP reached / games, mean turn | Moves after retrieval / decisions | Annotated moves | Successful writes / compactions |",
    "|---|---|---:|---:|---|---|---|---:|---|");
  for(const b of analysis.blocks) for(const [i,s] of b.seats.entries()){
    const milestone=m=>m.hits+"/"+b.games+", "+fmt(m.meanOwnTurn);
    lines.push("| "+[b.from+"–"+(b.from+b.games-1),["A","B"][i],s.points,fmt(s.meanOwnTurns),milestone(s.firstProvince),
      milestone(s.first15),s.afterExplicitRetrieval+"/"+s.decisions,s.annotated,s.noteWrites+" / "+s.summaries].join(" | ")+" |");
  }
  lines.push("","A player can use retained conversation without explicitly retrieving a file. Summaries and visible annotations describe behavior; the matched probes estimate the effect of the checkpoint.");
  const training=await trainingTraces(records,dir,stage);
  lines.push(...training.lines);
  const comparisons=await probeComparisons(records,dir,stage);
  if(comparisons.length) {
    const identical=comparisons.filter(c=>c.identical).length;
    const changed=comparisons.filter(c=>!c.identical);
    lines.push("", "## First differing action on matched deals", "",
      comparisons.length+" paired starts have both boards complete. "+identical+" had identical executed selections. In "+
      changed.filter(c=>c.focalActed).length+" the focal seat diverged first; in "+changed.filter(c=>!c.focalActed).length+" the opponent diverged first.",
      "", "The replay expands bulk treasure plays and checks the seat-visible state at each shared action. A difference can also arise from model sampling. Private files, summaries and transcripts can differ at the same board position.");
    for(const c of changed) {
      lines.push("", "Deal "+c.deal+", "+["A","B"][c.first]+" first, "+c.checkpoint+" checkpoint. At global turn "+c.turn+
        ", the "+(c.focalActed?"focal seat":"opponent")+" diverged after "+c.commonActions+" shared actions ("+c.kind+")."+
        (c.sameLabels?" Different legal option IDs had the same display labels.":""));
      for(const [label,move] of [["Retained game",c.retainedGame],["Fresh control",c.freshGame]]) {
        const notes=move.annotations.map(note=>note.replace(/\s+/g," ").slice(0,360));
        lines.push("",label+" chose "+(move.choices.join(", ") || "an empty selection")+
          (move.playAllTreasures?" within a bulk treasure play":"")+". "+
          (move.reads.length?"Files retrieved since the previous action: "+[...new Set(move.reads.map(r=>r.name+" v"+r.version))].join(", ")+". ":"")+
          (notes.length?"Action annotation: "+notes.join(" "):"No visible action annotation."));
      }
    }
  }
  if(stage==="live") {
    lines.push("","## Opening decision annotations","","For games 1, 10, 25 and 50, take each seat’s earliest annotated buy-phase action on its first two turns. Excerpts are model-written self-reports and may be absent.");
    for (const excerpt of training.excerpts)
      lines.push("", "Game "+excerpt.game+", seat "+["A","B"][excerpt.seat]+". "+
        (excerpt.text ? excerpt.coins+" coins, "+excerpt.labels.join(", ")+". "+excerpt.text.replace(/\s+/g," ").slice(0,360) : "No eligible annotation."));
  }
  const target=path.join(dir,"REPORT.md"), tmp=target+"."+process.pid+".tmp";
  await writeFile(tmp,lines.join("\n")+"\n",{mode:0o600}); await rename(tmp,target); console.log(target);
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(e=>{console.error(e.message); process.exitCode=1;});
