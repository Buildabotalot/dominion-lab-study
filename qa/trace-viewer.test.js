import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, appendFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { ModelRuntime } from "../app/src/model-runtime.js";
import { KINGDOMS } from "../app/src/cards.js";
import { MockTransport } from "../app/src/mock-provider.js";
import { projectGame, publisher } from "../app/scripts/trace-viewer.js";

test("replays verify the historical prefix, redact hidden data, and identify actual purchases",async t=>{
  const tmp=await mkdtemp(path.join(tmpdir(),"dominion-view-")); t.after(()=>rm(tmp,{recursive:true,force:true}));
  const source=path.join(tmp,"source"), out=path.join(tmp,"out"), folder=path.join(source,"game-01");
  await mkdir(source);
  const runtime=await ModelRuntime.open(folder,{kingdom:KINGDOMS[0],seed:"secret-deal-canary",
    transports:[new MockTransport("money"),new MockTransport("money")]});
  let state;
  try{await runtime.run();state=runtime.snapshot();}finally{await runtime.close();}
  const exportView=projectGame(state,1);
  assert.equal(exportView.steps.length,state.trace.length);
  assert.deepEqual(exportView.result.scores,state.game.result.scores);
  assert.ok(exportView.steps.some(s=>s.cardEvents.some(e=>e.kind==="play")));
  for(const [i,s] of exportView.steps.entries()){
    const obs=state.trace[i].observation;
    assert.deepEqual(s.hand,obs.players[s.actor].hand);
    const buys=s.cardEvents.filter(e=>e.kind==="buy");
    assert.deepEqual(buys.map(e=>e.card),s.kind==="buy"?s.choices.filter(c=>Object.hasOwn(obs.supply,c)):[]);
    if(s.kind!=="buy")assert.equal(buys.length,0);
    for(const e of s.cardEvents)assert.deepEqual(Object.keys(e).sort(),["card","kind","seat"]);
  }
  const update=await publisher(source,out);await update();
  const css = await readFile(path.join(out, "viewer.css"), "utf8");
  assert.doesNotMatch(css, /url\(/i, "the replay needs no external artwork");
  let data, catalog;
  const ctx={window:{DominionReplay:{game:g=>{data=g;},catalog:c=>{catalog=c;}}}};
  const js=path.join(out,"game-01.js"), before=await readFile(js,"utf8");
  vm.runInNewContext(before,ctx);
  assert.equal(data.steps.length,state.trace.length);
  assert.doesNotMatch(before,/"(?:seed|rng|privateData|initial|items|body|providerId|callId|authorization|privateReplay)"\s*:|secret-deal-canary/);
  const written=(await stat(js)).mtimeMs;
  await update(); assert.equal((await stat(js)).mtimeMs,written);
  const events=path.join(folder,"events.jsonl");
  await appendFile(events,"{");await update();assert.equal(await readFile(js,"utf8"),before);
  await appendFile(events,"}\n");await update();
  vm.runInNewContext(await readFile(path.join(out,"catalog.js"),"utf8"),ctx);
  assert.deepEqual(Array.from(catalog.issues),[1]);assert.equal(await readFile(js,"utf8"),before);
});

test("a recorded gain and attack response cannot be mislabeled as a buy or play",()=>{
  const player={hand:[],deckCount:4,inPlay:[],discardTop:null,handCount:0};
  const sample={game:{kingdom:["Witch"],events:[{turn:8,kind:"gain",data:{player:1,card:"Curse"}},{turn:8,kind:"draw",data:{player:0,count:2}}]},
    trace:[{actor:1,kind:"reaction",observation:{currentPlayer:0,players:[player,player],decision:{options:[]}},turn:8,eventRange:[0,2],choices:["Allow attack"],decisionNotes:[],memoryReads:[]}],
    sessions:[{model:"sample"}],config:{transportSources:["mock","mock"]}};
  const view=projectGame(sample,1);
  assert.deepEqual(view.steps[0].cardEvents,[{kind:"gain",seat:1,card:"Curse"}]);
});
