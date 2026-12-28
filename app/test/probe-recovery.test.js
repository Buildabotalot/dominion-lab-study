import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {PrivateJournal} from '../src/private-journal.js';
import {runAdviceProbe} from '../scripts/advice-probe.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const m={id:'meta/test',name:'Muse',provider:'Meta',input:.1,inputCeiling:.125,output:.5};
const opts=[{label:'Silver'}], p={id:'open',coins:4,board:'Gardens',state:{pending:{options:opts}}};
const originals=['empty','note'].map(arm=>({id:'open/Muse/'+arm,p,m,
  body:{model:m.id,max_tokens:320,messages:[{role:'user',content:arm}]},reserve:4000}));
const design={models:[m],positions:[p],trials:originals,digest,plan:digest(originals.map(t=>[t.id,t.body,t.reserve]))};
async function setup(t){
  const root=await mkdtemp(path.join(tmpdir(),'dominion-probe-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const [dir,cap] of [['live',320],['live-2048',2048]]){
    const j=await PrivateJournal.open(path.join(root,dir),()=>({}));
    const batch=originals.map(x=>{
      const body={...x.body,max_tokens:cap};
      return [x.id,body,cap===320?x.reserve:Math.ceil((Buffer.byteLength(JSON.stringify(body))+4096)*m.inputCeiling+cap*m.output)];
    });
    await j.commit({type:'plan',hash:digest(batch)});
    for(const x of originals){
      await j.commit({type:'reserve',id:x.id});
      await j.commit({type:'settle',id:x.id,micros:100,invalid:true,finishReason:'length'});
    }
    await j.close();
  }
  const url=pathToFileURL(path.join(root,'study.mjs'));
  const before=process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY='offline-fixture';
  t.after(()=>{if(before===undefined)delete process.env.OPENROUTER_API_KEY;else process.env.OPENROUTER_API_KEY=before;});
  const run=(mode='--live')=>runAdviceProbe(url,{...design,allowanceMicros:500000},[mode,'--recover-output']);
  const events=()=>readFile(path.join(root,'recovery','events.jsonl'),'utf8');
  return {root,run,events};
}
function fixture(t,completion){
  return t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(url.endsWith('/endpoints'))return Response.json({data:{id:m.id,endpoints:[{provider_name:m.provider,supported_parameters:['response_format','reasoning'],pricing:{prompt:0.0000001,completion:0.0000005}}]}});
    return completion(JSON.parse(init.body));
  });
}
const reply=(reason='stop',pick='Silver',provider='Meta')=>Response.json({provider,model:m.id,id:'fixture',usage:{cost:.001},
  choices:[{finish_reason:reason,message:{content:JSON.stringify({pick,annotation:'fixture'})}}]});

test('length escalates once per missing choice; status and duplicate starts cannot disrupt a paid batch',async t=>{
  const {root,run,events}=await setup(t);
  const stdout=[];t.mock.method(console,'log',v=>stdout.push(v));
  const sent=[];
  const fetch=fixture(t,async body=>{
    sent.push([body.messages[0].content,body.max_tokens]);assert.equal(body.reasoning.effort,'low');
    if(sent.length===1){
      const before=await events();await run('--status');assert.match(stdout.at(-1),/Request in progress/);
      await assert.rejects(run(),/journal_locked/);assert.equal(await events(),before);
    }
    return reply(body.messages[0].content==='empty'?'length':'stop');
  });
  await run();assert.deepEqual(sent,[['empty',4096],['empty',8192],['note',4096]]);
  const md=await readFile(path.join(root,'RECOVERY.md'),'utf8');assert.match(md,/Finished/);assert.match(md,/1 of 2/);
  const rows=await events(),count=fetch.mock.callCount();
  delete process.env.OPENROUTER_API_KEY;await run();await run('--status');
  assert.equal(fetch.mock.callCount(),count);assert.equal(await events(),rows);
});
test('unknown charge survives restart and blocks every resend',async t=>{
  const {run,events}=await setup(t);t.mock.method(console,'log',()=>{});
  fixture(t,()=>{throw Error('socket lost after dispatch');});
  await assert.rejects(run(),/socket lost/);
  const rows=await events();await assert.rejects(run(),/Unsettled charge/);assert.equal(await events(),rows);
});
test('illegal choice stays missing; the next trial runs; routing failures pause',async t=>{
  const {run,events}=await setup(t);t.mock.method(console,'log',()=>{});
  let n=0;
  fixture(t,()=>++n===1?reply('stop','invented'):reply('stop','Silver','Other'));
  await assert.rejects(run(),/unexpected route/);
  assert.equal(n,2);
  const rows=(await events()).trim().split('\n').map(l=>JSON.parse(l).event);
  assert.ok(rows.filter(r=>r.type==='settle').every(r=>r.invalid&&!r.pick));
});

test('a fresh study uses bounded recovery from its first call, without a legacy journal',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'fresh-dominion-probe-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const before=process.env.OPENROUTER_API_KEY;process.env.OPENROUTER_API_KEY='fixture';
  t.after(()=>{if(before===undefined)delete process.env.OPENROUTER_API_KEY;else process.env.OPENROUTER_API_KEY=before;});
  const url=pathToFileURL(path.join(root,'design.mjs'));
  t.mock.method(console,'log',()=>{});
  const bodies=[];fixture(t,b=>{bodies.push(b);return reply(bodies.length===1?'length':'stop');});
  await assert.rejects(runAdviceProbe(url,design,['--live']));
  await assert.rejects(runAdviceProbe(url,{...design,allowanceMicros:1},['--live']));
  assert.equal(bodies.length,0);
  await runAdviceProbe(url,{...design,allowanceMicros:500000},['--live']);
  assert.deepEqual(bodies.map(b=>b.max_tokens),[4096,8192,4096]);
  assert.match(await readFile(path.join(root,'ADAPTIVE.md'),'utf8'),/2 of 2 trial choices recorded/);
});
