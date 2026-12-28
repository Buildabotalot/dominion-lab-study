import assert from "node:assert/strict";
import {readFile,writeFile,rename} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {PrivateJournal} from "../src/private-journal.js";
import {reasoningCases} from "./kingdom-reasoning.js";
import {reduceProbes,readChoice} from "./reasoning-probes.js";
const stage=process.argv[2];
assert.ok(["live","rehearsal"].includes(stage));
const root=fileURLToPath(new URL("../../private/sonnet-50/",import.meta.url));
async function optional(file) {
  try {return JSON.parse(await readFile(file,"utf8"));} catch(e){if(e.code!=="ENOENT")throw e;return null;}
}
const dest=path.join(root,stage+"-both"), reasoning=path.join(root,stage+"-reasoning");
const game=await optional(path.join(root,stage,"results.json"));
const parts=[];
for(const n of [0,1,50]){
  const part=await optional(path.join(reasoning,"checkpoint-"+n+".json"));
  if(part){assert.equal(part.stage,stage);parts.push(part);}
}
let state=null;
try{state=await PrivateJournal.inspect(reasoning,reduceProbes);}catch(e){if(e.code!=="ENOENT")throw e;}
if(!parts.length && !game && !state){console.log(stage,"has no completed game or reasoning batch");}
else{
  const total=parts.reduce((n,p)=>n+p.rows.length,0);
  const plan=await PrivateJournal.inspect(dest,(_,e)=>e);
  assert.equal(plan.stage,stage);
  for(const p of parts)assert.equal(p.protocol,plan.protocol);
  if(state)assert.equal(state.design,plan.protocol);
  const dollars=micros=>"$"+(micros/1e6).toFixed(4);
  const lines=["# Sonnet game and reasoning studies","",stage==="live"?"OpenRouter live collection.":"Scripted rehearsal. All decisions below came from fixed test policies.","",
    (game?.analysis.trainingGames??0)+"/50 training games, "+(game?.records.filter(r=>r.phase==="probe" && r.status==="finished").length??0)+"/30 transfer games, and "+total+"/61 reasoning decisions in completed batches.",
    "", "The latest saved game report accounts for "+dollars(game?.spentUpperMicros??0)+
    " in game charges at the configured upper rates. Settled reasoning calls total "+dollars(state?.budget.spentUpperMicros??0)+
    ". The reasoning ledger currently reserves "+dollars(Object.values(state?.budget.reservations??{}).reduce((a,b)=>a+b,0))+".",
    "","## Exact decision scores","","| Game checkpoint | Seat | Note access | Correct / valid / attempted | Requested / got text | Witch switch | Remodel switch | Remodel threshold | Irrelevant swap |",
    "|---:|---|---|---:|---:|---|---|---|---|"];
  const pair=value=>value===null?"n/a":value?"both correct":"miss";
  for(const p of parts) for(const [key,g] of Object.entries(p.groups).sort(([a],[b])=>a.localeCompare(b))){
    const [seat,arm]=key.split("/");
    const rows=p.rows.filter(r=>r.seat===seat && r.arm===arm);
    lines.push("| "+[p.checkpoint,seat,arm,g.correct+" / "+g.valid+" / "+g.attempted,
      rows.filter(r=>r.requestedNote).length+" / "+rows.filter(r=>r.retrievedText).length,
      ...[g.witchSwitch,g.remodelSwitch,g.remodelThreshold,g.remodelIrrelevantSwap].map(pair)].join(" | ")+" |");
  }
  lines.push("","Fresh starts empty. Shown and available use the same frozen private entry for that seat. Requested counts include lookups that return empty. A switch pair requires the correct choice in both positions. The irrelevant-swap pair rewards keeping the same correct choice after a card substitution. A dash means a pair was unavailable or had an invalid response.","",
    "Only the game-50 batch includes a fresh control interleaved with both note conditions for each seat. Witch examples are public calibration items. Remodel uses four variants of one terminal decision. The pairs reuse cases and do not constitute independent evidence across many domains.");
  const sealed=new Set(parts.map(p=>String(p.checkpoint)));
  const unsealed=Object.entries(state?.replies??{}).filter(([id])=>!sealed.has(id.split("/")[0]));
  if(unsealed.length || state?.pending) {
    const items=new Map((await reasoningCases()).map(item=>[item.id,item]));
    const rows=[];
    for(const [id,reply] of unsealed) {
      if(!reply.routeOK || reply.pick?.choice===readChoice)continue;
      const [checkpoint,seat,arm,caseId]=id.split("/");
      const item=items.get(caseId), choice=reply.pick?.choice;
      assert.ok(item);
      const grade=choice==null?"invalid":item.grades[choice]===Math.max(...Object.values(item.grades))?"correct":"incorrect";
      rows.push([checkpoint,seat,arm,caseId,choice??"n/a",grade]);
    }
    lines.push("","## Decisions outside completed batches","",
      rows.filter(r=>r[5]==="correct").length+" correct across "+rows.filter(r=>r[5]!=="invalid").length+" valid final choices.",
      "", "| Checkpoint | Seat | Note access | Position | Choice | Grade |","|---|---|---|---|---|---|",
      ...rows.map(r=>"| "+r.join(" | ")+" |"));
    if(state?.pending) lines.push("", "One call is awaiting billing reconciliation. Its study request ID is \`"+state.pending.id+"\`.");
  }
  const file=path.join(dest,"REPORT.md"),tmp=file+"."+process.pid+".tmp";
  await writeFile(tmp,lines.join("\n")+"\n",{mode:0o600});await rename(tmp,file);console.log(file);
}
