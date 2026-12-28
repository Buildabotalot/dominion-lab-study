import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {reasoningCases} from "../scripts/kingdom-reasoning.js";
import {ask,reduceProbes,requestBody,selectNote,trialsFor,scoreGroups} from "../scripts/reasoning-probes.js";
import {PrivateJournal} from "../src/private-journal.js";
import {SONNET} from "../src/openrouter.js";
const cases=await reasoningCases();

test("reaction and Remodel graders flip after a relevant change and preserve the answer on the sham swap",()=>{
  const answers=cases.map(c=>c.labels.reduce((best,next)=>c.grades[next]>c.grades[best]?next:best));
  assert.deepEqual(answers,["Allow attack","Reveal Moat","Reveal Moat","Estate","Curse","Curse","Estate"]);
  assert.deepEqual([0,1,50].map(n=>trialsFor(cases,n,"fixture").length),[7,12,42]);
  for(const c of cases) {
    assert.equal(c.packet.view.players[1-c.packet.view.you].hand,undefined);
    const wire=JSON.stringify(requestBody(c,null,"fresh"));
    for(const field of ['"grades":','"rng":','"seed":','public-development']) assert.equal(wire.includes(field),false);
  }
});
test("direct and on-demand exposure use the same private entry and fresh sessions have no training text",()=>{
  const session={files:{"b.txt":"other","a.txt":"seat A marker"},compactions:0,items:[]};
  const note=selectNote(session), shown=requestBody(cases[0],note,"shown"), hidden=requestBody(cases[0],note,"available");
  assert.equal(note.name,"a.txt");assert.equal(selectNote({files:{},items:[],compactions:0}),null);
  assert.deepEqual(shown.response_format,hidden.response_format);
  assert.ok(JSON.stringify(shown).includes(note.text));assert.ok(!JSON.stringify(hidden).includes(note.text));
  const read=requestBody(cases[0],note,"available",{choice:"Read notebook",annotation:""});
  assert.equal(JSON.parse(read.messages.at(-1).content).notebookResult,note.text);
  assert.ok(!read.response_format.json_schema.schema.properties.choice.enum.includes("Read notebook"));
  assert.ok(!JSON.stringify(requestBody(cases[0],null,"fresh")).includes(note.text));
  assert.equal(selectNote({files:{},items:[{role:"assistant",content:"self-authored summary"}],compactions:1}).source,"context summary");
  const group=scoreGroups([{seat:"A",arm:"shown",item:"remodel-Gardens-41-base",correct:true},
    {seat:"A",arm:"shown",item:"remodel-Smithy-41-base",correct:false}])["A/shown"];
  assert.equal(group.remodelSwitch,false);assert.equal(group.remodelThreshold,null);
});
test("reserved requests survive a transport failure, settled IDs never charge twice, and a changed body cannot resume", async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),"sonnet-reasoning-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const j=await PrivateJournal.open(dir,reduceProbes);
  try {
    await j.commit({type:"init",design:"fixture",limit:5000000});
    const body=requestBody(cases[0],null,"fresh");
    let calls=0;
    const send=()=>{calls++;return {model:SONNET,provider:"Anthropic",usage:{cost:0.001},choices:[{
      finish_reason:"stop",message:{role:"assistant",content:JSON.stringify({choice:"Reveal Moat",annotation:"fixture"})}}]};};
    assert.ok((await ask(j,"a",body,true,send)).pick);
    await ask(j,"a",body,true,send);assert.equal(calls,1);assert.equal(j.data.budget.spentUpperMicros,1000);
    await assert.rejects(ask(j,"a",{...body,max_tokens:10},true,send),/differs/);
    await assert.rejects(ask(j,"b",body,true,()=>{throw Error("fixture interruption");}),/interruption/);
    await assert.rejects(ask(j,"b",body,true,send),/uncertain charge/);
    assert.equal(calls,1);assert.ok(j.data.budget.reservations.b>0);
  } finally {await j.close();}
});
