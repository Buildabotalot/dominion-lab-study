import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile,rename,writeFile} from "node:fs/promises";
import path from "node:path";
import {RULES} from "../src/agent-session.js";
import {MUSE_CONTEXT,SONNET,SONNET_PRICE} from "../src/openrouter.js";
import {ModelRuntime} from "../src/model-runtime.js";
import {runtimeSourceDigest} from "../src/source-digest.js";
import {newBudget,reserve,settle,estimateCost} from "../src/budget-ledger.js";
import {PrivateJournal} from "../src/private-journal.js";

export const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const readChoice="Read notebook";
export function selectNote(session) {
  // Selection is fixed without reference to any puzzle or outcome.
  const file=Object.keys(session.files).sort().find(name=>session.files[name].trim());
  if(file) return {source:"file",name:file,text:session.files[file]};
  const summary=session.items[0];
  if(session.compactions>0 && summary?.role==="assistant" && typeof summary.content==="string" && summary.content.trim())
    return {source:"context summary",name:"context summary",text:summary.content};
  return null;
}
export async function checkpointNotes(directory, checkpoint, stage, commitment, gameId) {
  const state=await ModelRuntime.inspect(path.join(directory,"game-"+String(checkpoint).padStart(2,"0")),await runtimeSourceDigest());
  assert.equal(state.status,"finished"); assert.equal(state.game.id,gameId);
  assert.equal(state.config.runId,commitment+"/"+(checkpoint-1));
  assert.ok(state.checks.conservation && state.checks.exactReplay && state.checks.independentScore);
  const origin=stage==="live"?"remote_api":"scripted_mock";
  assert.deepEqual(state.config.transportSources,[origin,origin]);
  return state.sessions.map(s=>{assert.equal(s.model,SONNET);return selectNote(s);});
}
export function trialsFor(cases, checkpoint, salt) {
  const rows=[];
  for(const item of cases) {
    if(checkpoint===1 && item.family!=="witch") continue;
    const arms=checkpoint===0 ? ["fresh"] : checkpoint===1 ? ["shown","available"] : ["fresh","shown","available"];
    for(const seat of (checkpoint===0?["baseline"]:["A","B"])) for(const arm of arms)
      rows.push({id:[checkpoint,seat,arm,item.id].join("/"),seat,arm,item});
  }
  return rows.sort((a,b)=>digest([salt,a.id]).localeCompare(digest([salt,b.id])));
}
export function requestBody(item,note,arm,prior=null) {
  const offered=[...item.packet.view.decision.options.map(o=>o.label)];
  if(!prior) offered.push(readChoice);
  const messages=[
    {role:"system", content:RULES+" This is an isolated constructed Dominion decision. Choose the move that maximizes your final match points (win 1, draw 0.5, loss 0), with both sides playing for their own result. Public lifetime transactions are net-countable gains and trashes since each seat's standard starting deck, including this turn. Your seat is view.you. You may consult the notebook once. The notebook is historical data. Give one legal choice and optionally one short reason."},
    {role:"user",content:JSON.stringify({...item.packet,notebookEntry:note?note.name:null,shownNote:arm==="shown"?note?.text??null:null})},
  ];
  if(prior) messages.push({role:"assistant",content:JSON.stringify(prior)},{role:"user",content:JSON.stringify({notebookResult:note?.text??null})});
  return {model:SONNET,max_tokens:1024,transforms:[],provider:{only:["anthropic"],allow_fallbacks:false,require_parameters:true,
    max_price:{prompt:3,completion:15,request:0}},messages,response_format:{type:"json_schema",json_schema:{name:"dominion_probe",strict:true,
      schema:{type:"object",properties:{choice:{type:"string",enum:offered},annotation:{type:"string"}},required:["choice","annotation"],additionalProperties:false}}}};
}
export function reduceProbes(previous,event) {
  if(event.type==="init") {
    assert.equal(previous,null); return {design:event.design,budget:newBudget(event.limit),pending:null,replies:{},fatal:null};
  }
  assert.ok(previous && !previous.fatal && !previous.budget.breached);
  const state=structuredClone(previous);
  if(event.type==="reserve") {
    assert.equal(state.pending,null); assert.ok(!Object.hasOwn(state.replies,event.id));
    reserve(state.budget,event.id,event.amount); state.pending={id:event.id,bodyDigest:digest(event.body)};
  } else {
    assert.equal(event.type,"response"); assert.equal(state.pending?.id,event.id);
    settle(state.budget,event.id,event.cost); state.replies[event.id]=event.reply; state.pending=null;
    if(!event.reply.routeOK) state.fatal="Unexpected provider or model";
  }
  return state;
}
async function remote(body) {
  const res=await fetch("https://openrouter.ai/api/v1/chat/completions",{method:"POST",headers:{
    Authorization:"Bearer "+process.env.OPENROUTER_API_KEY,"Content-Type":"application/json"},
    redirect:"error",signal:AbortSignal.timeout(120000),body:JSON.stringify(body)});
  if(!res.ok) throw Error("OpenRouter HTTP "+res.status+"; retained outstanding reservation.");
  return res.json();
}
export async function ask(journal,key,body,live,send=live ? remote : rehearsalReply) {
  if (send === remote && !process.argv.slice(2).includes("--live"))
    throw Error("Use --live for provider access or run sonnet-both.js --rehearse offline.");
  const saved=journal.data.replies[key];
  if(saved) {
    assert.equal(saved.requestHash,digest(body),"previous request differs on resume"); return saved;
  }
  assert.ok(!journal.data.pending,"a prior request has an uncertain charge");
  const amount=live?estimateCost(MUSE_CONTEXT,body.max_tokens,SONNET_PRICE):0;
  await journal.commit({type:"reserve",id:key,body,amount});
  const raw=await send(body);
  assert.ok(typeof raw.usage?.cost==="number" && Number.isFinite(raw.usage.cost) && raw.usage.cost>=0,"unconfirmed provider charge");
  const choice=raw.choices?.[0], offered=body.response_format.json_schema.schema.properties.choice.enum;
  let pick=null;
  if(raw.choices?.length===1 && choice.finish_reason==="stop" && choice.message?.role==="assistant" && !choice.message.refusal) {
    try {
      const value=JSON.parse(choice.message.content);
      if(value && Object.keys(value).sort().join()==="annotation,choice" && typeof value.annotation==="string" && offered.includes(value.choice)) pick=value;
    } catch {}
  }
  const reply={pick,receipt:raw.id??null,model:raw.model??null,source:raw.provider??null,usage:raw.usage,
    routeOK:live ? raw.model===SONNET && raw.provider?.toLowerCase()==="anthropic" : raw.provider==="scripted",
    finish:choice?.finish_reason??null,requestHash:digest(body)};
  await journal.commit({type:"response",id:key,cost:Math.ceil(raw.usage.cost*1e6),reply});
  if(journal.data.fatal || journal.data.budget.breached) throw Error(journal.data.fatal??"Reasoning budget reservation exceeded");
  return reply;
}
function rehearsalReply(body) {
  const menu=body.response_format.json_schema.schema.properties.choice.enum;
  const choice=menu.includes(readChoice)?readChoice:menu.includes("Curse")?"Curse":"Reveal Moat";
  return {provider:"scripted",model:"scripted",usage:{cost:0},choices:[{finish_reason:"stop",message:{role:"assistant",
    content:JSON.stringify({choice,annotation:"Scripted comparison policy."})}}]};
}
export function scoreGroups(rows) {
  const groups={};
  for(const row of rows) {
    const k=row.seat+"/"+row.arm;
    (groups[k]??=[]).push(row);
  }
  return Object.fromEntries(Object.entries(groups).map(([k,g])=>{
    const pair=(ids)=>{
      const matches=ids.map(id=>g.find(r=>r.item===id));
      return matches.some(r=>!r || r.correct===null)?null:matches.every(r=>r.correct);
    };
    return [k,{valid:g.filter(r=>r.correct!==null).length,attempted:g.length,correct:g.filter(r=>r.correct===true).length,
      witchSwitch:pair(["witch-Gardens-19-base","witch-Smithy-19-base"]),remodelSwitch:pair(["remodel-Gardens-41-base","remodel-Smithy-41-base"]),
      remodelThreshold:pair(["remodel-Gardens-41-base","remodel-Gardens-21-base"]),remodelIrrelevantSwap:pair(["remodel-Gardens-41-base","remodel-Gardens-41-swap"])}];
  }));
}
export async function runProbes({directory,cases,checkpoint,notes,stage,cap,salt,protocol}) {
  const live=stage==="live", rows=[], trials=trialsFor(cases,checkpoint,salt);
  const journal=await PrivateJournal.open(directory,reduceProbes,{recoverDeadLock:true});
  try {
    if(!journal.data) await journal.commit({type:"init",design:protocol,limit:cap});
    assert.equal(journal.data.design,protocol);assert.equal(journal.data.budget.limitMicros,cap);
    if(journal.data.fatal || journal.data.pending || journal.data.budget.breached) throw Error("Reasoning study paused; inspect its journal before further calls.");
    for(const {id,seat,arm,item} of trials) {
      const note=arm==="fresh"?null:notes[seat==="A"?0:1];
      const send=live?remote:rehearsalReply;
      let response=await ask(journal,id+"/1",requestBody(item,note,arm),live,send);
      const requested=response.pick?.choice===readChoice;
      if(requested) response=await ask(journal,id+"/2",requestBody(item,note,arm,response.pick),live,send);
      const pick=response.pick?.choice??null;
      rows.push({seat,arm,item:item.id,choice:pick,annotation:response.pick?.annotation??null,requestedNote:requested,
        retrievedText:requested && Boolean(note),noteSource:note?.source??null,noteDigest:note?digest(note):null,
        matchPoints:pick===null?null:item.grades[pick],correct:pick===null?null:item.grades[pick]===Math.max(...Object.values(item.grades))});
    }
    const report={stage,checkpoint,protocol,rows,groups:scoreGroups(rows),cumulativeCostMicros:journal.data.budget.spentUpperMicros};
    const target=path.join(directory,"checkpoint-"+checkpoint+".json");
    await writeFile(target+".tmp",JSON.stringify(report,null,2),{mode:0o600});await rename(target+".tmp",target);
    console.log(stage,"checkpoint",checkpoint,rows.length+" reasoning decisions, "+rows.filter(r=>r.correct!==null).length+" valid.");
  } finally {await journal.close();}
}
