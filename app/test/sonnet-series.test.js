import test from "node:test";
import assert from "node:assert/strict";
import { planSeries, gameSessions, analysis } from "../scripts/sonnet-series.js";
import { newGame, observe, history } from "../src/engine.js";
import { appendFrame } from "../src/agent-session.js";
import { OpenRouterTransport, buildRequest } from "../src/openai-provider.js";
import { museResponse, SONNET } from "../src/openrouter.js";

test("50 distinct learning boards and five held-out boards with seat-balanced matched controls", () => {
  const {deals, rounds} = planSeries();
  assert.equal(rounds.length,80);
  assert.equal(new Set(deals.map(d=>d.cards.join(","))).size,55);
  assert.equal(new Set(deals.map(d=>d.seed)).size,55);
  assert.ok(deals.every(d=>d.cards.length===10 && new Set(d.cards).size===10));
  for (const [i,r] of rounds.slice(0,50).entries())
    assert.deepEqual(r,{deal:i,first:i%2,phase:"training",arm:"both"});
  for (let deal=50;deal<55;deal++) for (const first of [0,1])
    assert.deepEqual(rounds.filter(r=>r.deal===deal && r.first===first).map(r=>r.arm).sort(),["A","B","fresh"]);
});
test("retained probes fork the correct frozen seat, both fresh seats start empty, and the same prompt reaches both", async () => {
  const {deals,rounds} = planSeries();
  const starting = gameSessions(rounds[0],null);
  for (const [i,s] of starting.entries()) {
    s.files["seat.txt"]="seat-marker-"+i; s.items.push({role:"assistant",content:"history-marker-"+i});
  }
  const next = gameSessions(rounds[1],starting);
  assert.deepEqual(next.map(s=>s.files),starting.map(s=>s.files));
  for (const arm of ["A","B","fresh"]) {
    const parent = structuredClone(starting);
    const sessions = gameSessions({phase:"probe",arm},parent);
    const d = deals[50], g = await newGame({kingdom:d.cards,seed:d.seed});
    for (const [i,s] of sessions.entries()) {
      const retained = arm===["A","B"][i];
      assert.deepEqual(s.files,retained ? parent[i].files : {});
      assert.deepEqual(s.items,retained ? parent[i].items : []);
      appendFrame(s,observe(g,i),history(g,i));
      const route = new OpenRouterTransport();
      const wire = route.wire(buildRequest(s));
      assert.equal(wire.model,SONNET);
      assert.deepEqual(wire.provider.only,["anthropic"]); assert.equal(wire.provider.allow_fallbacks,false);
      const json = JSON.stringify(wire);
      for (const secret of [d.seed,...g.rng.map(x=>x.key),"history-marker-"+(1-i)])
        assert.equal(json.includes(secret),false);
      assert.equal(json.includes("history-marker-"+i),retained);
      assert.match(wire.messages[0].content,/win this game/);
      const hidden = structuredClone(g);
      hidden.players[i].deck.reverse(); hidden.players[1-i].hand.reverse();
      hidden.rng[i].counter += 42;
      const comparison = gameSessions({phase:"probe",arm},parent)[i];
      appendFrame(comparison,observe(hidden,i),history(hidden,i));
      assert.deepEqual(route.wire(buildRequest(comparison)),wire);
      s.files["seat.txt"]="modified";
    }
    assert.deepEqual(parent,starting);
  }
  assert.throws(()=>museResponse({provider:"Meta"},{provider:"anthropic"}),/unexpected_route/);
});
test("fresh controls are compared within deal, first player and seat, with incomplete pairs left out", () => {
  const row=(arm,points,first=1)=>({status:"finished",phase:"probe",deal:50,first,arm,seats:points.map(points=>({points}))});
  const a=analysis([row("A",[1,0]),row("fresh",[0.5,0.5]),row("B",[1,0]),row("B",[0,1],0)]);
  assert.deepEqual(a.paired.map(p=>[p.pairedStarts,p.meanDifference]),[[1,0.5],[1,-0.5]]);
});

test("two injected Sonnet endpoints play a full board using wire menus and each writes a private checkpoint", async t => {
  const {mkdtemp,rm}=await import("node:fs/promises");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const {ModelRuntime,runtimeConfig}=await import("../src/model-runtime.js");
  const {SONNET_PRICE}=await import("../src/openrouter.js");
  const directory=await mkdtemp(join(tmpdir(),"dominion-sonnet-wire-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const {rounds,deals}=planSeries(), deal=deals[0];
  const config=runtimeConfig({paidExecution:true,accessVerified:true,environmentReviewed:true,limitMicros:8000000,prices:{[SONNET]:SONNET_PRICE}});
  const memoryWritten=[false,false], used=new Set();
  const transports=[0,1].map(seat=>new OpenRouterTransport({enabled:true,authorization:config,apiKey:"made-up-key",fetchImpl:async (url,options)=>{
    assert.equal(url,"https://openrouter.ai/api/v1/chat/completions");
    const wire=JSON.parse(options.body);
    assert.equal(options.body.includes(deal.seed),false);
    assert.equal(options.body.includes("private-fixture-seat-"+(1-seat)),false);
    assert.deepEqual(wire.provider.only,["anthropic"]);
    const type=wire.response_format.json_schema.name;
    used.add(type);
    let reply;
    if(type==="context_summary") reply={summary:"Keep playing the current kingdom."};
    else {
      assert.equal(type,"dominion_menu");
      const {menu,transcript}=JSON.parse(wire.messages[1].content);
      const frame=JSON.parse(transcript.findLast(x=>x.role==="user" && x.content?.startsWith('{"observation":')).content);
      assert.equal(frame.observation.you,seat);
      let pick;
      if(menu.includes("session_done")) {
        if(memoryWritten[seat]) pick={choice:"session_done"};
        else {pick={choice:"memory_write",args:{name:"self.txt",text:"private-fixture-seat-"+seat}}; memoryWritten[seat]=true;}
      } else {
        const moves=menu.filter(m=>/^c\d+ /.test(m) || m==="Submit selected cards");
        const buy=["Province","Gold","Silver"].map(card=>moves.find(m=>m.endsWith(" "+card))).find(Boolean);
        const choice=menu.includes("Play all treasures")?"Play all treasures":
          (frame.observation.decision.kind==="buy" ? buy || moves.find(m=>/end/i.test(m)) : null) || moves[0];
        assert.ok(choice);
        pick={choice};
      }
      reply={pick,annotation:"Fixture selection."};
    }
    return Response.json({model:SONNET,provider:"Anthropic",choices:[{finish_reason:"stop",message:{role:"assistant",content:JSON.stringify(reply)}}],
      usage:{prompt_tokens:100,completion_tokens:20,cost:0.0006}});
  }}));
  const rt=await ModelRuntime.open(directory,{transports,config,sessions:gameSessions(rounds[0],null),kingdom:{cards:deal.cards},seed:deal.seed});
  try {
    await rt.run();
    const s=rt.snapshot();
    assert.equal(s.status,"finished",s.error); assert.equal(s.game.result.status,"completed");
    assert.deepEqual(s.config.transportSources,["injected_http_fixture","injected_http_fixture"]);
    assert.ok(s.checks.exactReplay && s.checks.independentScore && s.checks.conservation);
    assert.deepEqual(s.sessions.map(p=>p.files["self.txt"]),["private-fixture-seat-0","private-fixture-seat-1"]);
    assert.ok(used.has("context_summary"));
  } finally {await rt.close();}
});

test("a missing control and an unreached starting seat keep uncertainty in the full-panel bounds", async ()=>{
  const {pairedTable}=await import("../scripts/sonnet-report.js");
  const r=(arm,first,a)=>({deal:50,phase:"probe",status:"finished",arm,first,seats:[{points:a},{points:1-a}]});
  const [deal]=pairedTable([r("A",0,1),r("fresh",0,0.5),r("fresh",1,0.5)],0);
  assert.equal(deal.mean,null);
  assert.deepEqual(deal.contrasts,[{value:0.5,low:0.5,high:0.5},{value:null,low:-0.5,high:0.5}]);
});

test("a paired trace identifies which seat changed first and preserves the explanation and file version", async () => {
  const {compareProbeActions,openingOpportunities}=await import("../scripts/sonnet-report.js");
  const initial={first:1}, actor=1;
  function game(card, id) {
    const trace=[{actor,kind:"buy",choices:[card],macro:false,decisionNotes:[{source:"assistant_text",text:card+" opening"}],
      memoryReads:[{name:"games.txt",version:4}],observation:{coins:4,players:[{turns:0},{turns:1}],
        decision:{options:[{card:"Silver"},{card:"Smithy"}]}}}];
    const atoms=[{view:"same",actor,kind:"buy",turn:3,step:0,labels:[card],selection:[id]}];
    return {initial,trace,atoms};
  }
  const left=game("Smithy","c2"), right=game("Silver","c1");
  const diff=compareProbeActions(left,right,0);
  assert.equal(diff.focalActed,false);
  assert.equal(compareProbeActions(left,right,1).focalActed,true);
  assert.deepEqual(diff.retainedGame.reads,[{name:"games.txt",version:4}]);
  assert.deepEqual(diff.freshGame.annotations,["Silver opening"]);
  assert.equal(compareProbeActions(left,left,1).identical,true);
  assert.throws(()=>compareProbeActions(left,{...right,initial:{first:0}},1),/probe setup mismatch/);
  const expected={card:"Smithy",complement:"Village",coins:4,actor,present:true,bought:true};
  assert.deepEqual(openingOpportunities(left.trace,["Village","Smithy"]),[expected]);
  assert.deepEqual(openingOpportunities(right.trace,["Smithy"]),[{...expected,present:false,bought:false}]);
  right.trace[0].observation.coins=5;
  assert.deepEqual(openingOpportunities(right.trace,["Village","Smithy"]),[]);
  left.trace[0].observation.players[1].turns=2;
  assert.deepEqual(openingOpportunities(left.trace,["Village","Smithy"]),[]);
});
