import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { policySummary } from '../scripts/baseline-report.js';
import { choosePaperBot, PAPER_BOT_IDS, paperBotSpec } from '../src/paper-bots.js';
import { chooseOpponent, sampleOpponent } from '../src/opponents.js';
import { studyConfig } from '../src/study-config.js';
import { createNotebookSchedule } from '../src/study.js';
import { newGame, applyAction, observe, history } from '../src/engine.js';
import { runGame, replay } from '../src/runner.js';
import { compareFixedState } from '../src/fixed-state.js';
import { KINGDOMS, CARDS } from '../src/cards.js';

function view(coins=5, provinces=8, kind='buy', hand=[]) {
  const options = (kind==='buy' ? ['Copper','Silver','Gold','Estate','Duchy','Province','Witch','Smithy','Village','Militia','Market'].filter(c=>CARDS[c].cost<=coins) : hand)
    .map((card,i)=>({id:`c${i}`,card,label:card}));
  if (kind==='buy'||kind==='action') options.push({id:'end',action:'end',label:'End'});
  return { you:0,supply:{Province:provinces},decision:{kind,min:1,max:1,options} };
}
const card = (v,answer) => v.decision.options.find(o=>o.id===answer.selection[0])?.card ?? 'end';
test('Paper menus use ordered lifetime quotas, repeated slots, and strict victory thresholds',()=>{
  const v=view(); const history=[{kind:'gain',player:0,card:'Witch'},{kind:'trash',player:0,card:'Witch'}];
  assert.equal(card(v,choosePaperBot(v,[],'paper_double_witch')),'Witch');
  assert.equal(card(v,choosePaperBot(v,history,'paper_double_witch')),'Witch');
  history.push({kind:'gain',player:0,card:'Witch'});
  assert.equal(card(v,choosePaperBot(v,history,'paper_double_witch')),'Silver');
  assert.equal(card(view(5,3),choosePaperBot(view(5,3),[],'paper_big_money')),'Silver');
  assert.equal(card(view(5,2),choosePaperBot(view(5,2),[],'paper_big_money')),'Duchy');
  assert.equal(card(view(2,2),choosePaperBot(view(2,2),[],'paper_big_money')),'end');
  assert.equal(card(view(2,1),choosePaperBot(view(2,1),[],'paper_big_money')),'Estate');
  assert.equal(card(view(8),choosePaperBot(view(8),[],'paper_big_money')),'Province');
});

test('Adapted menu choices agree with the pinned upstream Python buy function',()=>{
  assert.equal(createHash('sha256').update(readFileSync('research/vendor/domray/provincial_agent.py')).digest('hex'),
    '870aab90adb6ab99147add90c3b137cb01a3b0dd909f0b6db42d2dc8e7af2a50');
  // Extract the actual upstream helper through AST; no imports or source execution.
  const fixtures=[];
  for(const id of PAPER_BOT_IDS) for(const coins of [0,2,3,4,5,6,8]) for(const province of [1,2,3,8]) {
    const v=view(coins,province); fixtures.push({id,coins,province,menu:paperBotSpec(id).menu,
      offered:v.decision.options.filter(o=>o.card).map(o=>o.card),expected:card(v,choosePaperBot(v,[],id))});
  }
  const script=`import ast,json,sys\nfrom types import SimpleNamespace as N\nsrc=ast.parse(open('research/vendor/domray/provincial_agent.py').read())\nf=next(n for n in src.body if isinstance(n,ast.FunctionDef) and n.name=='provincial_buy_menu')\nns={'find_card_in_decision':lambda d,c:[d.index(c)+1] if c in d else [],'duchy_buy_threshold':3,'estate_buy_threshold':2}\nexec(compile(ast.Module(body=[f],type_ignores=[]),'pinned-buy-function','exec'),ns)\nfor x in json.load(sys.stdin):\n d=x['offered'];state=N(supply_piles={'Province':N(qty=x['province'])});menu=[(c,0,n) for c,n in x['menu']]\n result=ns['provincial_buy_menu'](d,state,menu);actual=d[result[0]-1] if result and result[0]>0 else 'end'\n assert actual==x['expected'],(x,actual)\nprint('matched')`;
  const r=spawnSync('python3',['-c',script],{input:JSON.stringify(fixtures),encoding:'utf8'});
  assert.equal(r.status,0,r.stderr); assert.equal(r.stdout.trim(),'matched'); assert.equal(fixtures.length,168);
});

test('Baseline summaries retain missing games and count paired deals separately',()=>{
  const game = (pairId, bots, result) => ({pairId,bots,result});
  const rows = [game('a',['x','y'],{status:'completed',winners:[0],turns:[15,14]}),
    game('a',['y','x'],{status:'completed',winners:[0,1],turns:[20,20]}),
    game('b',['x','y'],{status:'truncated',winners:[],turns:[3,3]}),
    game('c',['z','y'],{status:'completed',winners:[0],turns:[15,14]})];
  const s = policySummary(rows,'x');
  assert.equal(s.scheduled,3); assert.equal(s.completed,2); assert.equal(s.seedPairs,2);
  assert.equal(s.matchPoints,0.75); assert.equal(s.meanPlayerTurns,34.5);
  assert.deepEqual(s.missingOutcomeBounds,[0.5,2.5/3]);
  assert.equal(policySummary([], 'x').matchPoints,null);
});

test('Paper profiles are admitted explicitly without changing existing default distributions',()=>{
  for(const id of PAPER_BOT_IDS) {
    const config=studyConfig({design:'notebook_transfer',opponentFamilies:[id]});
    const m=createNotebookSchedule({...config,model:config.models[0]});
    assert(m.schedule.every(r=>r.opponent.family===id));
    assert.deepEqual(Object.keys(sampleOpponent(id)).sort(),['family','id']);
  }
  assert.deepEqual(studyConfig().opponentFamilies,['money','engine','pressure','gardens']);
});

test('Paper policies use detached legal history and do not consume cross-game memory',()=>{
  const v=view(), events=[]; const before=JSON.stringify([v,events]);
  const a=choosePaperBot(v,events,'paper_big_smithy');
  assert.equal(card(v,a),'Smithy'); assert.deepEqual(a.memoryUsed,[]);
  assert.equal(JSON.stringify([v,events]),before);
  const other=[{kind:'gain',player:1,card:'Smithy'}];
  assert.deepEqual(choosePaperBot(v,other,'paper_big_smithy'),a);
});

async function midgame() {
  let s=await newGame({seed:'continuation-regression',kingdom:KINGDOMS[2].cards});
  for(let n=0;n<200;n++) {
    if(s.pending.kind==='buy' && s.turn>=4) return s;
    const actor=s.pending.actor,v=observe(s,actor);
    const a=choosePaperBot(v,history(s,actor),'paper_big_money');
    s=(await applyAction(s,actor,{decisionId:v.decision.id,requestId:`step_${n}`,selection:a.selection})).state;
  }
  throw Error('fixture did not reach buy');
}
test('Midgame continuation preserves history and replays only the new action suffix',async()=>{
  const s=await midgame(), before=JSON.stringify(s), agents=[0,1].map(()=>({name:'Big Money',style:'paper_big_money',memory:{}}));
  const p=await runGame(KINGDOMS[2],0,agents,{initialState:s,policy:(v,e)=>choosePaperBot(v,e,'paper_big_money')});
  assert.equal(p.review.result.status,'completed'); assert(p.review.checks.exactReplay); assert(p.review.checks.independentScore);
  const last=await replay(p.privateReplay);
  assert.equal(last.ledger.length,s.ledger.length+p.privateReplay.ledger.length);
  assert.equal(JSON.stringify(s),before);
});
test('Fixed-state rollouts keep hidden state private, pair future randomness, and retain truncations',async()=>{
  const s=await midgame(), before=JSON.stringify(s), v=observe(s,s.pending.actor);
  const candidates=v.decision.options.slice(0,2).map(o=>o.id), seeds=['RNG_CANARY_A','RNG_CANARY_B'];
  const config={candidates,seeds,profiles:[{family:'paper_big_money'},{family:'paper_big_smithy'}],maxDecisions:1};
  const r=await compareFixedState(s,config);
  assert.equal(r.outcomes.length,4); assert(r.outcomes.every(o=>o.status==='truncated' && o.matchPoints===null));
  assert(r.rows.every(o=>o.meanMatchPoints===null && JSON.stringify(o.missingOutcomeBounds)==='[0,1]'));
  for(const canary of [...seeds,...s.rng.map(x=>x.key)]) assert(!JSON.stringify(r).includes(canary));
  assert.equal(JSON.stringify(s),before);
  await assert.rejects(compareFixedState(s,{...config,candidates:[candidates[0],candidates[0]]}),/invalid_fixed_state_candidates/);
});
