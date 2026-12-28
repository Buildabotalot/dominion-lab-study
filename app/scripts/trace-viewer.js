// Read-only projector. The public dashboard build deliberately excludes these local study files.
import { PrivateJournal } from "../src/private-journal.js";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { ModelRuntime } from "../src/model-runtime.js";
import { runtimeSourceDigest } from "../src/source-digest.js";
import { CARDS } from "../src/cards.js";

const project = fileURLToPath(new URL("../../", import.meta.url));
const source = path.resolve(process.env.DOMINION_TRACE_DIR || path.join(project, "private/sonnet-50/rehearsal"));
const destination = path.join(project, "private/trace-viewer");
const assets = path.join(project, "app/trace-viewer");
const rules = Object.fromEntries(Object.entries(CARDS).map(([name,c]) => [name, {cost:c.cost, type:c.type, text:c.text, attack:!!c.attack, reaction:!!c.reaction}]));

export function projectGame(state, number) {
  const steps = state.trace.map(t => {
    const o = t.observation, p = o.players[t.actor], opponent = o.players[1-t.actor];
    return {
      turn:t.turn, actor:t.actor, owner:o.currentPlayer, kind:t.kind, phase:o.phase,
      actions:o.actions, buys:o.buys, coins:o.coins, supply:o.supply,
      hand:p.hand, deckCount:p.deckCount, inPlay:p.inPlay, discardTop:p.discardTop,
      opponentHandCount:opponent.handCount, opponentInPlay:opponent.inPlay, trash:o.trash,
      prompt:t.prompt, options:o.decision.options.map(x=>x.label), choices:t.choices, bulk:t.macro,
      cardEvents:state.game.events.slice(...t.eventRange)
        .filter(e=>["play","buy","gain"].includes(e.kind) && e.turn===t.turn && Object.hasOwn(CARDS,e.data.card))
        .map(e=>({kind:e.kind,seat:e.data.player,card:e.data.card})),
      notes:t.decisionNotes.filter(n=>["assistant_text","provider_summary"].includes(n.source)).map(n=>({source:n.source,text:n.text})),
      reads:t.memoryReads.map(r=>({name:r.name,version:r.version}))
    };
  });
  const result = state.game.result;
  return {number, phase:number<=50?"Training":"Transfer", kingdom:state.game.kingdom,
    status:state.status, cause:state.error, model:state.sessions[0].model,
    remote:state.config.transportSources?.every(s=>s==="remote_api")===true,
    steps, result:result ? {scores:result.scores, winners:result.winners, turns:result.turns} : null};
}

async function atomic(file, text) {
  const tmp=file+"."+randomUUID()+".tmp";
  await writeFile(tmp,text,{mode:0o600}); await rename(tmp,file);
}
// A sibling classic script loads in ordinary file:// browsers without a local web server.
function script(callback, data) {
  return "window.DominionReplay."+callback+"("+JSON.stringify(data).replace(/[<\u2028\u2029]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"))+");\n";
}

export async function publisher(dir=source, out=destination) {
  await mkdir(out,{recursive:true,mode:0o700});
  for (const file of ["index.html","viewer.css","viewer.js"]) await copyFile(path.join(assets,file),path.join(out,file));
  const digest=await runtimeSourceDigest(), cache=new Map();
  let previous="", lastWrite=0;
  return async function update(watching=false) {
    let files;
    try { files=await readdir(dir); } catch(e){ if(e.code!=="ENOENT") throw e; files=[]; }
    const games=[], issues=[];
    for(const name of files.filter(s=>/^game-\d{2}$/.test(s)).sort()) {
      const number=Number(name.slice(5));
      const folder=path.join(dir,name);
      let entry=cache.get(number);
      try {
        const info=await stat(path.join(folder,"events.jsonl"),{bigint:true});
        const stamp=[info.ino,info.size,info.mtimeNs].join("-");
        if(entry?.stamp!==stamp) {
          const state=await ModelRuntime.inspect(folder,digest);
          if(!state) continue;
          const data=projectGame(state,number);
          const version=createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0,20);
          if(entry?.summary.version!==version) {
            await atomic(path.join(out,name+".js"),script("game",{...data,version}));
          }
          entry={stamp,summary:{number,version,status:data.status,turn:data.steps.at(-1)?.turn??null,steps:data.steps.length}};
          cache.set(number,entry);
        }
      } catch(e) {
        if(e.code!=="ENOENT" && e.message!=="incomplete_journal") issues.push(number);
      }
      if(entry) games.push(entry.summary);
    }
    const summary=JSON.stringify({games,issues,watching});
    if(summary!==previous || (watching && Date.now()-lastWrite>12000)) {
      await atomic(path.join(out,"catalog.js"),script("catalog",{games,issues,watching,updated:Date.now(),rules}));
      previous=summary; lastWrite=Date.now();
    }
    return games;
  };
}

async function watchFiles() {
  const lockDir=path.join(destination,".watcher");
  let lock;
  try { lock=await PrivateJournal.open(lockDir,()=>null,{recoverDeadLock:true}); }
  catch(e) { if(e.message==="journal_locked")return; throw e; }
  try {
    const update=await publisher();
    let done=false;
    const stop=()=>{done=true;};
    process.once("SIGTERM",stop);process.once("SIGINT",stop);
    try {
      await update(true);
      console.log(path.join(destination,"index.html"));
      while(!done){await delay(3000);if(!done)await update(true);}
    } finally { process.removeListener("SIGTERM",stop);process.removeListener("SIGINT",stop); }
  } finally { await lock.close(); }
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const flags=process.argv.slice(2);
  if(flags.length>1 || (flags.length && flags[0]!=="--watch"))throw Error("Use --watch or omit flags");
  if(flags[0]==="--watch")await watchFiles();
  else {const update=await publisher();await update();console.log(path.join(destination,"index.html"));}
}
