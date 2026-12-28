import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { auditStudy } from "../scripts/study-audit.js";
import { StudyRunner } from "../src/study-runner.js";
import { MUSE } from "../src/openrouter.js";
import { OpenRouterTransport } from "../src/openai-provider.js";
import { newSession, notebookSession, sessionTool } from "../src/agent-session.js";
import { newGame, applyAction } from "../src/engine.js";
import { KINGDOMS } from "../src/cards.js";
import { ModelRuntime, runtimeConfig } from "../src/model-runtime.js";
import { MockTransport } from "../src/mock-provider.js";

test("Audit verifies notebook-only starts and covers every call including truncated paired games",async t=>{
  const root=await mkdtemp(path.join(tmpdir(),"dominion-trace-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const directory=path.join(root,"study");
  const notebook={version:"notebook-1",model:MUSE,files:{"plan.txt":"UNREAD_CANARY"},source:{
    kind:"synthetic_fixture",id:"audit-test",game:1,limitations:"Test only."}};
  const runner=await StudyRunner.open(directory,{models:[MUSE],design:"notebook_transfer",probePairs:2,
    maxDecisions:3,notebook,opponentFamilies:["paper_big_smithy"]});
  let report;
  try {
    while(runner.report().status!=="finished") await runner.step();
    report=runner.report();
  } finally {await runner.close();}
  const reportFile=path.join(directory,"report.json");
  await writeFile(reportFile,JSON.stringify(report));
  const {summary,output}=await auditStudy(directory,path.join(root,"audits"));
  assert.equal(summary.auditedPairs,2);
  assert.equal(summary.firstPlayerPairs,1);assert.equal(summary.secondPlayerPairs,1);
  const raw=await readFile(path.join(output,"calls.jsonl"),"utf8");
  assert.doesNotMatch(raw,/UNREAD_CANARY|encrypted_content|"rng"|"seed"/);
  const calls=raw.trim().split("\n").map(line=>JSON.parse(line));
  assert.equal(calls.length,report.attempts.reduce((n,a)=>n+a.calls,0));
  assert.equal(summary.settledCalls,calls.length);
  assert.ok(calls.every(c=>c.dispatchEvent && c.responseEvent && c.requestEvent && c.usage));
  report.schedule.schedule[0].first=1;
  await writeFile(reportFile,JSON.stringify(report));
  await assert.rejects(auditStudy(directory,path.join(root,"audits")));
});

test("Same Muse buy decision changes only after its notebook is explicitly retrieved, even across compaction",async t=>{
  const root=await mkdtemp(path.join(tmpdir(),"dominion-memory-control-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  let game=await newGame({id:"matched-memory-test",seed:"notebook-wire",names:["Player 1","Player 2"],kingdom:KINGDOMS[2].cards});
  let i=0;
  while(game.pending.kind==="treasure") game=(await applyAction(game,0,{decisionId:game.pending.id,requestId:"prep"+i++,selection:[game.pending.options.find(o=>o.card).id]})).state;
  const checkpoint=newSession(MUSE);
  sessionTool(checkpoint,"memory_write",{name:"plan.txt",text:"PRIVATE_CHOOSE_SILVER"});
  for(const arm of ["fresh","notebook"]) {
    const learner=arm==="fresh"?newSession(MUSE):notebookSession(MUSE,{},checkpoint.files);
    const authorization={paidExecution:true,accessVerified:true,environmentReviewed:true,limitMicros:1000000,
      prices:{[MUSE]:{inputCeiling:0.125,output:0.5}}};
    let round=0;
    const transport=new OpenRouterTransport({enabled:true,authorization,apiKey:"made-up-key",fetchImpl:async(_,req)=>{
      const wire=JSON.parse(req.body);round++;
      assert.doesNotMatch(req.body,/OTHER_SEAT_NOTE|made-up-key/);
      if(round===1 || round===3) assert.ok(!req.body.includes("PRIVATE_CHOOSE_SILVER"));
      const last=wire.messages.findLast(m=>m.role==="tool");
      let name="memory_read",args={name:"plan.txt",offset:0};
      if(round===2) { name="context_compact";args={summary:"I will reread my notebook."}; }
      if(round===4) {
        const found=JSON.parse(last.content);
        const card=found.text==="PRIVATE_CHOOSE_SILVER"?"Silver":"Estate";
        const frame=JSON.parse(wire.messages.findLast(m=>m.role==="user").content);
        const d=frame.observation.decision;
        name="game_act";args={decisionId:d.id,selection:[d.options.find(o=>o.card===card).id]};
      }
      return Response.json({model:MUSE,provider:"Meta",usage:{prompt_tokens:100,completion_tokens:10,cost:0.00002},
        choices:[{finish_reason:"tool_calls",message:{role:"assistant",tool_calls:[{
          id:"call"+round,type:"function",function:{name,arguments:JSON.stringify(args)}}]}}]});
    }});
    const runtime=await ModelRuntime.open(path.join(root,arm),{initialState:game,kingdom:KINGDOMS[2],
      sessions:[learner,notebookSession(MUSE,{},{"plan.txt":"OTHER_SEAT_NOTE"})],
      transports:[transport,new MockTransport()],config:runtimeConfig(authorization)});
    try {
      for(let j=0;j<4;j++)await runtime.step();
      const [d]=runtime.review().trace;
      assert.deepEqual(d.choices,[arm==="fresh"?"Estate":"Silver"]);
      assert.deepEqual(d.memoryRead,arm==="fresh"?[]:["plan.txt"]);
      assert.equal(runtime.checkpoints()[0].compactions,1);
    } finally {await runtime.close();}
  }
});
