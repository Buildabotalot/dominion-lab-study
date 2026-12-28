import assert from 'node:assert/strict';
import {readFile,writeFile,rename} from 'node:fs/promises';
import {boundedTrials,eligibleTrial} from './probe-recovery.js';
import {fileURLToPath} from 'node:url';
import {PrivateJournal} from '../src/private-journal.js';
import {newBudget,reserve,settle} from '../src/budget-ledger.js';
import {setTimeout as wait} from 'node:timers/promises';

export async function runAdviceProbe(studyURL,design,argv=process.argv.slice(2)){
  const {models,positions,trials:originals,plan:originalPlan,digest}=design;

  const recovery=argv.includes('--recover-output');
  // New studies declare their allowance and use bounded attempts from the first call.
  const adaptive=!recovery && design.allowanceMicros!==undefined;
  const bounded=adaptive||recovery;
  const longer=recovery||argv.includes('--long-output');
  const longerTrials=originals.map(t=>{
    const body={...t.body,max_tokens:2048};
    const reserve=Math.ceil((Buffer.byteLength(JSON.stringify(body))+4096)*t.m.inputCeiling+body.max_tokens*t.m.output);
    return {...t,body,reserve};
  });
  const hashPlan=batch=>digest(batch.map(t=>[t.id,t.body,t.reserve]));
  async function completedBatch(folder,batch){
    const prior=await PrivateJournal.inspect(fileURLToPath(new URL(folder,studyURL)),(s,e)=>{
      if(e.type==='plan'){assert.equal(s,null);assert.equal(e.hash,hashPlan(batch));return {paid:0,done:{},pending:null};}
      if(e.type==='reserve'){assert.equal(s.pending,null);assert.ok(!s.done[e.id]);s.pending=e.id;}
      else{assert.equal(e.type,'settle');assert.equal(e.id,s.pending);assert.ok(Number.isSafeInteger(e.micros)&&e.micros>=0);s.pending=null;s.paid+=e.micros;s.done[e.id]=e;}
      return s;
    });
    assert.equal(prior.pending,null);assert.deepEqual(Object.keys(prior.done).sort(),batch.map(t=>t.id).sort());
    return prior;
  }
  let previousSpend=0, outcomes={};
  if(longer)previousSpend=(await completedBatch('./live/',originals)).paid;
  if(recovery){
    const previous=await completedBatch('./live-2048/',longerTrials);
    previousSpend+=previous.paid;
    outcomes=previous.done;
  }
  const missing=originals.filter(t=>outcomes[t.id]?.invalid&&outcomes[t.id].finishReason==='length');
  const trials=bounded?boundedTrials(recovery?missing:originals):longer?longerTrials:originals;
  const allowance=design.allowanceMicros;
  assert.ok(Number.isSafeInteger(allowance)&&allowance>0);
  const limit=allowance-previousSpend;
  const plan=adaptive?digest([allowance,hashPlan(trials)]):hashPlan(trials);
  const maximum=trials.reduce((sum,t)=>sum+t.reserve,0);
  assert.ok(maximum<=limit);
  const folder=adaptive?'./adaptive/':recovery?'./recovery/':longer?'./live-2048/':'./live/';
  const directory=fileURLToPath(new URL(folder,studyURL));
  const byId=new Map(trials.map(t=>[t.id,t]));
  function reduce(previous,e){
    if(!previous){
      assert.equal(e.type,'plan');assert.equal(e.hash,plan);
      return {budget:newBudget(limit),done:{},pending:null};
    }
    const s=structuredClone(previous), t=byId.get(e.id);assert.ok(t);
    if(e.type==='reserve'){
      assert.equal(s.pending,null);assert.ok(eligibleTrial(t,s.done));assert.ok(!s.budget.breached);
      reserve(s.budget,e.id,t.reserve);s.pending=e.id;
    }else{
      assert.equal(e.type,'settle');assert.equal(s.pending,e.id);
      settle(s.budget,e.id,e.micros);s.done[e.id]=e;s.pending=null;if(e.routeOK===false)s.fatal=true;
    }
    return s;
  }
  function parseReply(raw,t,aliases){
    assert.ok(aliases.has(raw.model)&&raw.provider?.toLowerCase()===t.m.provider.toLowerCase(),'route_mismatch');
    assert.equal(raw.choices?.length,1,'invalid_choice_count');
    const c=raw.choices[0];assert.equal(c.finish_reason,'stop','provider_finish');
    let result;
    try{result=JSON.parse(c.message?.content);}catch{throw Error('malformed_json');}
    assert.ok(t.p.state.pending.options.some(o=>o.label===result?.pick),'illegal_menu_choice');
    assert.equal(typeof result.annotation,'string','missing_annotation');return {pick:result.pick,annotation:result.annotation};
  }
  async function preflight(t){
    let res;
    for(let attempt=0;attempt<3;attempt++){
      try{
        res=await fetch('https://openrouter.ai/api/v1/models/'+t.id+'/endpoints',{redirect:'error',signal:AbortSignal.timeout(15000)});
        if(res.status!==429&&res.status<500)break;
      }catch(e){if(attempt===2)throw e;}
      if(attempt<2)await wait(500*(2**attempt));
    }
    if(!res.ok)throw Error('Endpoint metadata unavailable for '+t.name);
    const {data}=await res.json();
    const route=data.endpoints?.find(e=>e.provider_name?.toLowerCase()===t.provider.toLowerCase()&&
      (!bounded || e.supported_parameters?.includes('reasoning')) && e.supported_parameters?.includes('response_format') && Number.isFinite(Number(e.pricing?.prompt)) && e.pricing?.prompt!=null &&
      e.pricing?.completion!=null && Number(e.pricing.prompt)*1e6<=t.input+1e-8&&Number(e.pricing.completion)*1e6<=t.output+1e-8&&
      Number(e.pricing.input_cache_write??0)*1e6<=t.inputCeiling+1e-8 && Number(e.pricing.request??0)===0);
    assert.ok(route,'Configured route or pricing unavailable for '+t.name);
    return new Set([t.id,data.id,data.canonical_slug].filter(x=>typeof x==='string'));
  }
  const safe=s=>String(s).replace(/[|\r\n]/g,' ');
  async function report(s,{readOnly=false}={}){
    let grade;try{grade=JSON.parse(await readFile(new URL('grades.json',studyURL),'utf8'));assert.equal(grade.plan,originalPlan);}catch(e){if(e.code!=='ENOENT')throw e;}
    if(bounded){
      const cases=trials.filter(t=>t.id.endsWith('/recovery-1'));
      const attempts=Object.values(s.done);
      const next=trials.find(t=>eligibleTrial(t,s.done));
      let state=next ? (s.active ? 'Running' : 'Ready to resume') : 'Finished';
      if(s.pending)state=s.active ? 'Request in progress' : 'Paused: charge unconfirmed';
      if(s.budget.breached)state='Paused: provider exceeded reservation';
      if(s.fatal)state='Paused: route mismatch';
      const coverage=models.map(m=>{
        const rows=originals.filter(t=>t.m.id===m.id).map(t=>outcomes[t.id]);
        return rows.filter(r=>r?.pick).length+'/'+rows.length+' legal '+m.name+' choices';
      }).join(', ');
      const total=previousSpend+s.budget.spentUpperMicros;
      const rows=[adaptive?'# Model comparison':'# Gardens comparison recovery','',state+'. Total recorded $'+(total/1e6).toFixed(4)+' of $'+(allowance/1e6)+'.',
        '',attempts.filter(e=>e.pick).length+' of '+cases.length+(adaptive?' trial choices recorded. ':' previously missing choices recovered. ')+attempts.length+' calls settled.',
        '', adaptive?'Both models use the same low effort setting and the same staged output limits.':('Matched 2,048-token coverage: '+coverage+'. Supplemental calls use a different output budget and low reasoning effort.'),'',
        '| Trial | 4,096-token attempt | 8,192-token attempt |','|---|---|---|'];
      const display=e=>!e?'n/a':safe(e.pick||(e.finishReason==='length'?'Output limit':e.diagnostic||'Invalid response'));
      for(const t of cases)rows.push('| '+t.baseId+' | '+display(s.done[t.id])+' | '+display(s.done[t.baseId+'/recovery-2'])+' |');
      const name=adaptive?'ADAPTIVE':'RECOVERY';
      const file=new URL(name+'.md',studyURL),tmp=new URL(name+'.tmp',studyURL);
      if(readOnly){console.log(rows.join('\n'));return;}
      await writeFile(tmp,rows.join('\n')+'\n',{mode:0o600});await rename(tmp,file);
      return;
    }
    const tally=Object.keys(s.done).length;
    const lines=['# Muse and Sonnet on Gardens advice','',tally+'/24 live replies settled. Recorded cost $'+(s.budget.spentUpperMicros/1e6).toFixed(4)+'.','',
      '| Opening | Kingdom swap | Model | Empty → note | Change in rollout match points, Big Smithy / Gardens policy |','|---:|---|---|---|---|'];
    for(const p of positions)for(const m of models){
      const base=p.id+'/'+m.name+'/';const no=s.done[base+'empty'],yes=s.done[base+'note'];
      const show=r=>r?(r.pick||(r.finishReason==='length'?'Output limit':'Invalid response')):'Pending';
      const deltas=grade&&yes?.pick&&no?.pick?['paper_big_smithy','gardens'].map(policy=>{
        const rows=grade.scores[p.id],a=rows[yes.pick][policy],b=rows[no.pick][policy];
        return (a.reduce((n,v,i)=>n+v-b[i],0)/a.length).toFixed(3);
      }).join(' / '):'n/a';
      lines.push('| $'+p.coins+' | '+p.board+' | '+m.name+' | '+safe(show(no))+' → '+safe(show(yes))+' | '+deltas+' |');
    }
    lines.push('','Positive values mean the move selected with the note scored more match points under that continuation policy. Each comparison uses eight paired shuffle seeds and a fixed Big Smithy opponent. These are conditional estimates from scripted play. One model reply per condition measures sensitivity in these openings only.');
    if(s.pending)lines.push('','Unresolved provider request. The runner will not resend it.');
    const output=new URL(longer?'RESULTS-2048.md':'RESULTS.md',studyURL),tmp=new URL(longer?'RESULTS-2048.tmp':'RESULTS.tmp',studyURL);
    if(readOnly){console.log(lines.join('\n'));return;}
    await writeFile(tmp,lines.join('\n')+'\n',{mode:0o600});await rename(tmp,output);
  }
  const mode=argv[0];
  assert.ok(['--check','--live','--report','--status'].includes(mode), 'Use --live for provider access or --check to run offline.');
  if(mode==='--status'){
    let state;
    for(let i=0;i<4;i++){
      try{state=await PrivateJournal.inspect(directory,reduce);break;}
      catch(e){if(e.code==='ENOENT')break;if(e.message!=='incomplete_journal'||i===3)throw e;await wait(40);}
    }
    let active=false;
    try{
      const lock=JSON.parse(await readFile(new URL(folder+'writer.lock',studyURL),'utf8'));
      if(Number.isSafeInteger(lock.pid)&&lock.pid>0){process.kill(lock.pid,0);active=true;}
    }catch(e){if(e.code==='EPERM')active=true;else if(!['ENOENT','ESRCH'].includes(e.code)&&!(e instanceof SyntaxError))throw e;}
    await report({...state,budget:state?.budget??newBudget(limit),done:state?.done??{},active},{readOnly:true});
  }else if(mode==='--check'){
    for(const t of trials){
      const content=JSON.parse(t.body.messages[1].content);
      assert.ok(!JSON.stringify(content).includes(t.p.state.rng[0].key));
      assert.ok(!('deck' in content.observation.players[0])&&!('hand' in content.observation.players[1]));
      const dup=originals.find(x=>x.p===t.p&&x.m!==t.m&&x.hasNote===t.hasNote);
      assert.deepEqual(t.body.messages,dup.body.messages);assert.deepEqual(t.body.response_format,dup.body.response_format);
      const blank=JSON.parse(originals.find(x=>x.p===t.p&&x.m===t.m&&!x.hasNote).body.messages[1].content);
      assert.deepEqual({...content,priorNote:null},blank);
      let start=reduce(null,{type:'plan',hash:plan});
      if(t.baseId&&t.id.endsWith('/recovery-2')){
        const first=t.baseId+'/recovery-1';
        assert.throws(()=>reduce(start,{type:'reserve',id:t.id}));
        start=reduce(start,{type:'reserve',id:first});
        start=reduce(start,{type:'settle',id:first,micros:50,invalid:true,finishReason:'length'});
      }
      const held=reduce(start,{type:'reserve',id:t.id});
      assert.throws(()=>reduce(held,{type:'reserve',id:t.id}));
      const end=reduce(held,{type:'settle',id:t.id,micros:50});assert.throws(()=>reduce(end,{type:'reserve',id:t.id}));
      const reply=pick=>({provider:t.m.provider,model:t.m.id,choices:[{finish_reason:'stop',message:{content:JSON.stringify({pick,annotation:'fixture'})}}]});
      const aliases=new Set([t.m.id]);parseReply(reply(t.p.state.pending.options[0].label),t,aliases);
      assert.throws(()=>parseReply(reply('not in menu'),t,aliases));
    }
    console.log('Verified '+trials.length+' inputs, menu enforcement, paired prompts, duplicate blocking and batch reservation $'+(maximum/1e6).toFixed(4));
  }else{
    const j=await PrivateJournal.open(directory,reduce,{recoverDeadLock:true});
    try {
      if(!j.data)await j.commit({type:'plan',hash:plan});
      await report(j.data);
      if(mode==='--live'&&(j.data.pending||j.data.budget.breached||j.data.fatal)){
        throw Error('Unsettled charge, breached reservation or route mismatch; live calls paused.');
      }
      if(mode==='--live'&&trials.some(t=>eligibleTrial(t,j.data.done))){
        const key=process.env.OPENROUTER_API_KEY;
        if(!key)throw Error('Set OPENROUTER_API_KEY before live use.');
        const aliases=new Map();for(const m of new Set(trials.map(t=>t.m)))aliases.set(m.id,await preflight(m));
        for(const row of Object.values(j.data.done)){
          const m=byId.get(row.id).m;
          if(!aliases.get(m.id).has(row.model)||row.provider?.toLowerCase()!==m.provider.toLowerCase())throw Error('Unexpected saved route or model.');

        }
        for(const t of trials){
          if(!eligibleTrial(t,j.data.done))continue;
          await report({...j.data,active:true});
          await j.commit({type:'reserve',id:t.id});
          const res=await fetch('https://openrouter.ai/api/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(t.body),redirect:'error',signal:AbortSignal.timeout(90000)});
          if(!res.ok)throw Error('OpenRouter HTTP '+res.status+' on '+t.id+'; request held pending billing verification.');
          const raw=await res.json(),usd=raw.usage?.cost;
          if(typeof usd!=='number'||!Number.isFinite(usd)||usd<0)throw Error('Missing charge. Request held pending billing verification.');
          let answer={};try{answer=parseReply(raw,t,aliases.get(t.m.id));}catch(error){answer={invalid:true,finishReason:raw.choices?.[0]?.finish_reason??null,diagnostic:error.message.split('\n')[0]};}
          await j.commit({type:'settle',id:t.id,micros:Math.ceil(usd*1e6),model:raw.model,provider:raw.provider,receipt:raw.id,usage:raw.usage,...answer,routeOK:aliases.get(t.m.id).has(raw.model)&&raw.provider?.toLowerCase()===t.m.provider.toLowerCase()});
          await report({...j.data,active:true});console.log(t.id,answer.pick??'invalid');
          if(j.data.budget.breached)throw Error('Provider exceeded reservation.');

          if(!aliases.get(t.m.id).has(raw.model)||raw.provider?.toLowerCase()!==t.m.provider.toLowerCase())throw Error('Provider returned unexpected route or model.');
        }
      }
    }finally{try{await report(j.data??{budget:newBudget(limit),done:{}});}finally{await j.close();}}
  }
}
