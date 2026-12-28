import assert from "node:assert/strict";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newGame } from "../src/engine.js";
import { KINGDOM_CARDS, resolveKingdom } from "../src/kingdom-config.js";
import { forkSession, newSession } from "../src/agent-session.js";
import { MockTransport } from "../src/mock-provider.js";
import { OpenRouterTransport } from "../src/openai-provider.js";
import { SONNET, SONNET_PRICE, museAccess } from "../src/openrouter.js";
import { ModelRuntime, runtimeConfig } from "../src/model-runtime.js";
import { PrivateJournal } from "../src/private-journal.js";
import { runtimeSourceDigest } from "../src/source-digest.js";
import { replayDecisions } from "./matched-trajectories.js";
import { playSummary } from "./muse-matched.js";

const root = fileURLToPath(new URL("../../private/sonnet-50/", import.meta.url));
const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const settings = {maxInputTokens: 96000, compactAtTokens: 32000, maxOutputTokens: 2048,
  maxSummaryBytes: 4096, maxMemoryBytes: 16384};
function shuffle(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
export function planSeries() {
  const deals = [], used = new Set();
  while (deals.length < 55) {
    const cards = shuffle(KINGDOM_CARDS).slice(0,10).sort();
    const key = cards.join("/");
    if (used.has(key)) continue;
    used.add(key);
    deals.push({id: randomUUID(), seed: randomBytes(32).toString("hex"), cards});
  }
  const rounds = deals.slice(0,50).map((_, deal) => ({deal, first: deal % 2, phase: "training", arm: "both"}));
  for (let deal = 50; deal < deals.length; deal++) {
    const probes = [0,1].flatMap(first => ["A","B","fresh"].map(arm => ({deal, first, phase: "probe", arm})));
    rounds.push(...shuffle(probes));
  }
  return {deals, rounds};
}

export function gameSessions(round, parent) {
  return [0,1].map(seat => {
    const inherit = round.phase === "training" ? round.deal > 0 : round.arm === ["A","B"][seat];
    const session = inherit ? forkSession(parent[seat]) : newSession(SONNET, settings);
    assert.equal(session.model, SONNET);
    return Object.assign(session, {matchedSeries: true, winSeries: true, studyPhase: round.phase});
  });
}
async function summarize(state, round) {
  const {game, trace} = state;
  const record = {...round, cards: game.kingdom, status: state.status, reason: state.error,
    spentUpperMicros: state.budget.spentUpperMicros, heldMicros: Object.values(state.budget.reservations).reduce((a,b)=>a+b,0)};
  if (state.status !== "finished") return record;
  assert.equal(game.result.status, "completed");
  assert.ok(state.checks.exactReplay && state.checks.independentScore && state.checks.conservation);
  const {first15} = await replayDecisions(state.initial, game.ledger, trace);
  record.seats = [0,1].map(seat => {
    const {opening, firstProvinceBuyTurn, choicesAfterRetrieval} = playSummary({learnerSeat: seat}, state);
    const own = trace.filter(d => d.actor === seat);
    const memory = state.memoryEvents.filter(e => e.actor === seat && !e.result.error);
    return {points: game.result.winners.includes(seat) ? 1 / game.result.winners.length : 0,
      turns: game.result.turns[seat], vp: game.result.scores[seat], deck: game.result.decks[seat],
      first15: first15[seat], firstProvinceBuyTurn, opening, decisions: own.length, choicesAfterRetrieval,
      annotated: own.filter(d => d.decisionNotes.length).length,
      noteWrites: memory.filter(e=>e.tool === "memory_write").length,
      summaries: memory.filter(e=>e.tool === "context_compact").length};
  });
  return record;
}
export function analysis(records) {
  const games = records.filter(r => r.status === "finished");
  const training = games.filter(r => r.phase === "training"), blocks = [];
  for (let i = 0; i < training.length; i += 10) {
    const window = training.slice(i,i+10);
    blocks.push({from: i+1, games: window.length, seats: [0,1].map(s => {
      const seats = window.map(r=>r.seats[s]);
      const total = key => seats.reduce((n,x)=>n+x[key],0);
      const milestone = key => {
        const hits = seats.map(x=>x[key]).filter(Number.isFinite);
        return {hits: hits.length, meanOwnTurn: hits.length ? hits.reduce((a,b)=>a+b)/hits.length : null};
      };
      return {points: total("points"), meanOwnTurns: total("turns") / seats.length,
        firstProvince: milestone("firstProvinceBuyTurn"), first15: milestone("first15"),
        decisions: total("decisions"), afterExplicitRetrieval: total("choicesAfterRetrieval"),
        annotated: total("annotated"), noteWrites: total("noteWrites"), summaries: total("summaries")};
    })});
  }
  const paired = [0,1].map(seat => {
    const contrasts = [];
    for (const r of games.filter(g=>g.phase === "probe" && g.arm === ["A","B"][seat])) {
      const fresh = games.find(g=>g.arm === "fresh" && g.deal === r.deal && g.first === r.first);
      if (fresh) contrasts.push({deal: r.deal - 49, first: r.first, difference: r.seats[seat].points - fresh.seats[seat].points});
    }
    return {checkpoint: ["A","B"][seat], pairedStarts: contrasts.length, contrasts,
      meanDifference: contrasts.length ? contrasts.reduce((n,c)=>n+c.difference,0) / contrasts.length : null};
  });
  return {trainingGames: training.length, blocks, paired};
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  assert.ok(["--prepare","--status","--rehearse","--live"].includes(mode), "Use --live for provider access or --rehearse to run offline.");
  const live = mode === "--live", stage = mode === "--rehearse" ? "rehearsal" : "live";
  const directory = path.join(root, stage), statusFile = path.join(directory,"results.json");
  if (mode === "--status") {
    for (const label of ["live","rehearsal"]) {
      try {
        const r = JSON.parse(await readFile(path.join(root,label,"results.json"),"utf8"));
        console.log(label, r.analysis.trainingGames + "/50 training;", r.records.filter(x=>x.phase==="probe" && x.status==="finished").length + "/30 probes;", r.records.at(-1)?.status ?? "unstarted");
      } catch (e) { if (e.code !== "ENOENT") throw e; console.log(label, "no recorded games"); }
    }
    return;
  }
  const limitArg = args.find(a=>a.startsWith("--limit-usd="));
  const stepsArg = args.find(a=>a.startsWith("--through="));
  assert.ok(args.every(a=>a===limitArg || a===stepsArg));
  const through = stepsArg ? Number(stepsArg.slice(10)) : 80;
  assert.ok(Number.isSafeInteger(through) && through >= 1 && through <= 80);
  if (limitArg) assert.ok(live && /^--limit-usd=[1-9][0-9]*(?:\.[0-9]{1,2})?$/.test(limitArg));
  const source = await runtimeSourceDigest();
  const runner = hash(await readFile(fileURLToPath(import.meta.url),"utf8"));
  const manifest = await PrivateJournal.open(path.join(root,stage+"-schedule"), (previous, event) => {
    assert.equal(previous,null); assert.equal(event.version,1); return event;
  }, {recoverDeadLock:true});
  let design;
  try {
    if (!manifest.data) await manifest.commit({version:1,source,runner,model:SONNET,settings,...planSeries()});
    design = manifest.data;
  } finally {await manifest.close();}
  assert.equal(design.source,source,"runtime changed since schedule was frozen");
  assert.equal(design.runner,runner,"runner changed since schedule was frozen");
  const commitment = hash(design);
  if (mode === "--prepare") {
    console.log("Frozen 50 training kingdoms and 5 held-out kingdoms, 30 probe games. Commitment",commitment); return;
  }
  const lock = await PrivateJournal.open(path.join(directory,"controller"), (previous, event)=>{
    assert.equal(previous,null); return event;
  }, {recoverDeadLock:true});
  try {
    const requested = limitArg ? Math.round(Number(limitArg.split("=")[1])*1e6) : null;
    if (live && !lock.data) assert.ok(Number.isSafeInteger(requested) && requested>0,"set --limit-usd on first live launch");
    if (!lock.data) await lock.commit({commitment, stage, limitMicros:live ? requested : 0});
    const control = lock.data;
    assert.equal(control.commitment,commitment); assert.equal(control.stage,stage);
    if (requested !== null) assert.equal(control.limitMicros,requested,"budget already set");
    if (live && (!process.env.OPENROUTER_API_KEY || !await museAccess(process.env.OPENROUTER_API_KEY,globalThis.fetch,SONNET)))
      throw Error("OpenRouter key or pinned Sonnet route unavailable");
    const records = [];
    let previousSessions = null, spent = 0;
    for (const [index,round] of design.rounds.slice(0,through).entries()) {
      const deal = design.deals[round.deal], kingdom = resolveKingdom("custom",deal.cards);
      const sessions = gameSessions(round,previousSessions);
      const initial = await newGame({kingdom:kingdom.cards, names:["Player 1","Player 2"], id:deal.id, seed:deal.seed, first:round.first});
      const config = runtimeConfig({runId:commitment+"/"+index,paidExecution:live,environmentReviewed:true,accessVerified:live,
        limitMicros:control.limitMicros-spent, prices:{[SONNET]:SONNET_PRICE}});
      const transports = [0,1].map(()=>live ? new OpenRouterTransport({enabled:true,authorization:config,apiKey:process.env.OPENROUTER_API_KEY}) : new MockTransport("money"));
      const game = await ModelRuntime.open(path.join(directory,"game-"+String(index+1).padStart(2,"0")),
        {kingdom,first:round.first,initialState:initial,transports,config,sessions,recoverDeadLock:true});
      try {
        const start = game.snapshot();
        assert.equal(start.initialSessionsDigest,hash(sessions)); assert.deepEqual(start.initial,initial);
        assert.equal(start.config.runId,config.runId); assert.equal(start.budget.limitMicros,config.limitMicros);
        if (["playing","reflecting"].includes(start.status)) await game.run();
        const end = game.snapshot(), row = await summarize(end,round);
        records.push(row); spent += row.spentUpperMicros;
        const report = {stage,model:SONNET,commitment,capMicros:control.limitMicros,spentUpperMicros:spent,
          records,analysis:analysis(records)};
        // Keep the highest completed prefix when inspecting an earlier stopping point.
        let priorLength = 0;
        try {priorLength=JSON.parse(await readFile(statusFile,"utf8")).records.length;}
        catch(e) {if(e.code!=="ENOENT")throw e;}
        if(records.length >= priorLength) {
          await writeFile(statusFile+".tmp",JSON.stringify(report,null,2),{mode:0o600}); await rename(statusFile+".tmp",statusFile);
        }
        if(end.status!=="finished") throw Error("Stopped on game "+(index+1)+" / "+end.status+" / "+end.error);
        if(round.phase==="training") previousSessions=game.checkpoints();
        console.log(stage,index+1,round.phase,round.arm,row.seats.map(s=>s.vp).join("–"));
      } finally {await game.close();}
    }
  } finally {await lock.close();}
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main().catch(e=>{console.error(e.message); process.exitCode=1;});
