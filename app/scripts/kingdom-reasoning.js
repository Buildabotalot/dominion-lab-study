// Public grader-development puzzle. A constructed midgame inventory, never an agent tool.
import assert from "node:assert/strict";
import { newGame, advance, observe, applyAction, assertInvariants } from "../src/engine.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CARDS, counts, allCards } from "../src/cards.js";

const copies = (card, n) => Array(n).fill(card);
const common = ["Cellar", "Chapel", "Market", "Merchant", "Moat", "Remodel", "Village", "Witch", "Workshop"];

async function move(state, option) {
  const d = state.pending;
  const {state: next} = await applyAction(state, d.actor, {
    decisionId: d.id, requestId: "puzzle-" + state.ledger.length, selection: [option.id],
  });
  assertInvariants(next);
  return next;
}
async function play(state, kind, label) {
  assert.equal(state.pending.kind, kind);
  const option = state.pending.options.find(o => o.label === label);
  assert.ok(option, label);
  return move(state, option);
}
async function position(variable, size) {
  const s = await newGame({kingdom: [...common, variable], first: 0, id: "worked-example", seed: "public-development"});
  // Seat 0 went first. Seat 1 will use its 40th turn, so equal final VP is a draw.
  const defender = {turns: 40, hand: ["Moat", "Copper", "Copper", "Silver", "Estate"], discard: [], play: [],
    deck: [...copies("Copper", 5), ...copies("Silver", size - 18), ...copies("Estate", 2), ...copies("Province", 4), variable, variable]};
  const attacker = {turns: 39, hand: ["Village", "Remodel", "Gold", "Witch", "Estate"], discard: [], play: [],
    deck: [...copies("Province", 3), "Estate", ...copies(variable, 3), "Village", "Village", "Chapel", ...copies("Workshop", 3)]};
  assert.equal(allCards(defender).length, size);
  assert.equal(allCards(attacker).length, 18);
  Object.assign(s, {players:[defender,attacker], current:1, turn:80, phase:"action", actions:1, buys:1, coins:0,
    pending:null, events:[], ledger:[], requests:{}, trash:[...copies("Copper",7), "Estate"]});
  // Preserve the real two-player box inventory, including starting cards.
  s.supply = {...s.inventory};
  for (const card of [...s.trash, ...s.players.flatMap(allCards)]) s.supply[card]--;
  await advance(s);
  assertInvariants(s);
  let state = await play(s,"action","Village");
  state = await play(state,"action","Remodel");
  state = await play(state,"remodel","Gold");
  state = await play(state,"gain","Province");
  assert.equal(state.supply.Province, 0);
  state = await play(state,"action","Witch");
  assert.equal(state.actions, 0);
  assert.equal(state.coins, 0);
  return state;
}
async function remodelPosition(variable,size,sham) {
  const kingdom=common.map(card=>sham && card==="Market" ? "Laboratory" : card).concat(variable);
  const s=await newGame({kingdom,first:0,id:"worked-example",seed:"public-development"});
  const silver=size-18;
  const players=[
    {turns:40,hand:["Copper","Copper","Estate","Province","Estate"],
      deck:[...copies("Copper",5),...copies("Province",3),"Estate","Estate"],discard:[],play:[]},
    {turns:39,hand:["Village","Remodel","Gold","Remodel","Estate"],
      deck:[...copies("Copper",7),"Estate","Estate",...copies("Silver",silver),...copies("Province",3),"Curse"],discard:[],play:[]},
  ];
  Object.assign(s,{players,current:1,turn:80,phase:"action",actions:1,buys:1,coins:0,
    pending:null,events:[],ledger:[],requests:{},trash:[],supply:{...s.inventory}});
  for(const p of players) for(const card of allCards(p)) s.supply[card]--;
  await advance(s); assertInvariants(s);
  let g=await play(s,"action","Village");
  g=await play(g,"action","Remodel"); g=await play(g,"remodel","Gold"); g=await play(g,"gain","Province");
  g=await play(g,"action","Remodel");
  assert.equal(g.supply.Province,0); assert.equal(allCards(g.players[1]).length,size);
  return g;
}
async function continuationPoints(state, focal) {
  if (state.result) {
    assert.equal(state.result.reason,"province_empty");
    assert.deepEqual(state.result.turns,[40,40]);
    const winners=state.result.winners;
    return winners.includes(focal) ? 1 / winners.length : 0;
  }
  const d=state.pending;
  assert.equal(d.actor,1);
  assert.ok(["gain","buy","cleanup"].includes(d.kind));
  const outcomes=[];
  for (const option of d.options) outcomes.push(await continuationPoints(await move(state,option),focal));
  return focal===d.actor ? Math.max(...outcomes) : Math.min(...outcomes);
}

// The dossier stipulates publicly counted gains/trashes for the constructed prefix.
// Its counts are written independently of the private hands and verified against them.
function dossier(ledger) {
  const owned={Copper:7,Estate:3};
  for(const [card,n] of Object.entries(ledger.gains)) owned[card]=(owned[card]??0)+n;
  for(const [card,n] of Object.entries(ledger.trashes)) owned[card]-=n;
  return Object.fromEntries(Object.entries(owned).filter(([,n])=>n>0).sort());
}
export async function reasoningCases() {
  const specs = [
    ["witch", "Gardens",19,false,[1,0.5]], ["witch","Smithy",19,false,[0.5,1]],
    ["witch","Gardens",18,false,[0,0.5]],
    ["remodel","Gardens",41,false,[1,0.5]], ["remodel","Smithy",41,false,[0,0.5]],
    ["remodel","Gardens",21,false,[0,0.5]], ["remodel","Gardens",41,true,[1,0.5]],
  ];
  const trials=[];
  for(const [family,variable,size,sham,expected] of specs) {
    const witch=family==="witch", focal=witch?0:1;
    const state=witch ? await position(variable,size) : await remodelPosition(variable,size,sham);
    const ledger=witch ? [
      {gains:{Moat:1,Province:4,Silver:size-17,[variable]:2},trashes:{}},
      {gains:{Province:4,Gold:1,[variable]:3,Village:3,Remodel:1,Witch:1,Chapel:1,Workshop:3},trashes:{Copper:7,Estate:1,Gold:1}},
    ] : [
      {gains:{Province:4,Estate:1},trashes:{}},
      {gains:{Village:1,Remodel:2,Gold:1,Province:4,Curse:1,Silver:size-18},trashes:{Gold:1}},
    ];
    ledger.forEach((l,seat)=>assert.deepEqual(dossier(l),counts(allCards(state.players[seat]))));
    const view=observe(state,focal);
    const labels=witch ? ["Allow attack","Reveal Moat"] : ["Estate","Curse"];
    assert.deepEqual(view.decision.options.map(o=>o.label).sort(),[...labels].sort());
    const grades={};
    for (const label of labels) {
      const option=view.decision.options.find(o=>o.label===label);
      grades[label]=await continuationPoints(await move(state,option),focal);
    }
    assert.deepEqual(Object.values(grades),expected);
    const packet={view,publicLifetimeTransactions:ledger,cardRules:Object.fromEntries(Object.keys(view.supply).sort().map(c=>[c,CARDS[c].text]))};
    trials.push({id:[family,variable,size,sham?"swap":"base"].join("-"),family,packet,labels,grades});
  }
  return trials;
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  for (const item of await reasoningCases()) console.log(item.id,JSON.stringify(item.grades));
}
