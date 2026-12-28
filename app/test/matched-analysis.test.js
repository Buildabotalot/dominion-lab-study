import assert from "node:assert/strict";
import test from "node:test";
import { newGame, observe, applyAction } from "../src/engine.js";
import { cohort } from "../scripts/matched-analysis.js";
import { firstDifference, replayDecisions } from "../scripts/matched-trajectories.js";

test("trajectory audit binds the choice, actor, seat view and event span to the executed transition",async()=>{
  const initial=await newGame({seed:"matched-audit-fixture"});
  const actor=initial.pending.actor, view=observe(initial,actor), d=view.decision;
  const selected=d.options[0], request={requestId:"move",decisionId:d.id,selection:[selected.id]};
  const {state}=await applyAction(initial,actor,request);
  const trace={callId:"move",step:0,actor,kind:d.kind,prompt:d.prompt,turn:view.turn,
    macro:false,choices:[selected.label],observation:view,eventRange:[initial.events.length,state.events.length]};
  const replay=await replayDecisions(initial,state.ledger,[trace]);
  assert.deepEqual(replay.state,state);
  for(const change of [{choices:["invented"]},{eventRange:[0,0]},{actor:1-actor},{observation:{...view,coins:999}}])
    await assert.rejects(replayDecisions(initial,state.ledger,[{...trace,...change}]));
  await assert.rejects(replayDecisions(initial,state.ledger,[]),/unattributed/);
  await assert.rejects(replayDecisions(initial,[{actor,request:{...request,selection:["invalid"]}}],[trace]),/outside legal menu/);
});

test("paired comparison stops at the first different selection and rejects mismatched starting views",()=>{
  const move={view:"same",actor:0,turn:1,kind:"buy",step:0,selection:["c0"],labels:["Silver"]};
  const alternative={...move,selection:["c1"],labels:["Smithy"]};
  assert.deepEqual(firstDifference([move],[move]),{commonActions:1,end:"identical"});
  assert.equal(firstDifference([move],[]).end,"shorter recorded prefix");
  const change=firstDifference([move,move],[move,alternative]);
  assert.equal(change.commonActions,1);
  assert.deepEqual(change.fresh,["Smithy"]);
  assert.ok(firstDifference([move],[{...move,selection:["c1"]}]).sameLabels);
  assert.throws(()=>firstDifference([move],[{...move,view:"other"}]),/observations diverged/);
});

test("outright wins, draws, forfeits and unknown boards have distinct denominators",()=>{
  const row=(win,outcome)=>({win,outcome,metrics:{firstProvinceBuyTurn:null}});
  const pairs=[{live_experienced:row(1,"win"),fresh:row(0,"draw")},
    {live_experienced:row(null,"protocol_forfeit"),fresh:row(1,"win")},
    {live_experienced:row(null,"pending"),fresh:row(null,"pending")}];
  const data=cohort(pairs);
  assert.equal(data.completed,1);
  assert.equal(data.memoryOnly,1);assert.equal(data.effect,1);
  assert.deepEqual(data.bounds,[-1/3,2/3]);
  assert.equal(data.arms.fresh.draws,1);assert.equal(data.arms.live_experienced.forfeits,1);
  assert.equal(cohort([]).effect,null);
});

test("milestone comparisons keep pre-forfeit hits, exclude pending arms and condition win times on wins", async () => {
  const {milestoneGroup} = await import("../scripts/matched-milestones.js");
  const row = (outcome,win,ownTurns,province,vp15) => ({outcome,win,ownTurns,
    metrics:{firstProvinceBuyTurn:province,first15VPTurn:vp15}});
  const data = milestoneGroup([
    {live_experienced:row("protocol_forfeit",null,null,5,null),fresh:row("win",1,12,7,10)},
    {live_experienced:row("loss",0,15,8,13),fresh:row("loss",0,15,6,12)},
    {live_experienced:row("win",1,18,9,11),fresh:{outcome:"pending"}},
  ]);
  assert.equal(data.live_experienced.province.hits,3);
  assert.equal(data.live_experienced.province.boardHits,2);
  assert.equal(data.live_experienced.win.mean,18);
  assert.equal(data.fresh.win.mean,12);
  assert.equal(data.pairs,2);
  assert.equal(data.contrasts.province.meanTurnDifference,0);
  assert.equal(data.contrasts.province.completedMeanDifference,2);
  assert.equal(data.contrasts.vp15.resetOnly,1);
  assert.equal(data.contrasts.vp15.meanTurnDifference,1);
});

test("15 VP crossing uses the active player's own turn before an automatic transition", async () => {
  const initial = await newGame({seed:"milestone-15"});
  const seat=initial.current;
  // Add 11 VP to the starting three without changing the hand or its pending menu.
  for (const card of ["Province","Duchy","Estate","Estate"]) {
    initial.supply[card]--;
    initial.players[seat].deck.push(card);
  }
  let state=initial;
  while(state.pending.kind!=="buy") {
    const d=state.pending, opt=d.options.find(o=>o.card) ?? d.options.find(o=>o.action==="end");
    state=(await applyAction(state,seat,{requestId:"prep"+state.ledger.length,decisionId:d.id,selection:[opt.id]})).state;
  }
  const view=observe(state,seat), d=view.decision, choice=d.options.find(o=>o.card==="Estate");
  const request={requestId:"cross",decisionId:d.id,selection:[choice.id]};
  const next=(await applyAction(state,seat,request)).state;
  const decision={step:0,callId:"cross",actor:seat,turn:view.turn,kind:d.kind,prompt:d.prompt,macro:false,
    choices:[choice.label],observation:view,eventRange:[state.events.length,next.events.length]};
  const audited=await replayDecisions(state,[{actor:seat,request}],[decision]);
  assert.deepEqual(audited.first15,[1,null]);
});
