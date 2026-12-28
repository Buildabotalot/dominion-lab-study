// Offline researcher export. Replay recorded events without creating a player session or issuing requests.
import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { readFile, mkdir, mkdtemp, open, writeFile, rm } from "node:fs/promises";
import { PrivateJournal } from "../src/private-journal.js";
import { ModelRuntime } from "../src/model-runtime.js";
import { newGame } from "../src/engine.js";
import { analyzeStudy, publicSchedule } from "../src/study.js";
import { newSession, notebookSession, sessionSettings } from "../src/agent-session.js";
import { MockTransport } from "../src/mock-provider.js";

import { notebookSummary } from "../src/study-notebook.js";

export async function auditStudy(directory, outputRoot) {
  const report = JSON.parse(await readFile(path.join(directory,"report.json"),"utf8"));
  const recorded = await PrivateJournal.inspect(directory,(prev,event) => {
    if (event.type === "init") return { init:event, attempts:[] };
    if (event.type === "completed") prev.attempts.push(event.attempt);
    return prev;
  });
  const {manifest, execution, provenance, notebook} = recorded.init;
  assert.deepEqual(JSON.parse(JSON.stringify(publicSchedule(manifest))), report.schedule);
  assert.deepEqual(recorded.attempts, report.attempts);
  assert.deepEqual(report.provenance,provenance);
  assert.equal(report.inferenceSource,execution.inferenceSource);
  assert.equal(createHash("sha256").update(JSON.stringify(execution)).digest("hex"),provenance.executionDigest);
  if (notebook) assert.deepEqual(notebookSummary(notebook),provenance.notebook);
  assert.deepEqual(analyzeStudy(manifest, recorded.attempts),report.analysis);
  const paired = manifest.design === "notebook_transfer", settings = sessionSettings(provenance.specification);
  const summary = { studyId:provenance.studyId, recordedRuntimeDigest:provenance.sourceDigest,
    inferenceSource:execution.inferenceSource, scheduled:manifest.schedule.length, recorded:recorded.attempts.length,
    scheduledPairs:paired ? report.analysis.comparisons.length : null, auditedProbeStarts:0, auditedPairs:0,
    firstPlayerPairs:0, secondPlayerPairs:0, reservedCalls:0, settledCalls:0, learnerCalls:0, rejectedCalls:0, 
    undispatchedCalls:0, learnerReadsReturningText:0, games:[] };
  const pairStarts = new Map();
  await mkdir(outputRoot,{recursive:true,mode:0o700});
  const output = await mkdtemp(path.join(outputRoot,"trace-"));
  const file = await open(path.join(output,"calls.jsonl"),"wx",0o600);
  try {
    for (const row of manifest.schedule) {
      const attempt = recorded.attempts.find(a=>a.id===row.id);
      if ((!attempt && report.active?.id !== row.id) || attempt?.runtimeStatus === "blocked_by_learning_failure") continue;
      assert.match(row.id,/^[a-f0-9-]{36}$/i);
      const calls = new Map(), seat = row.learnerSeat;
      let seq = 0;
      const game = await ModelRuntime.inspect(path.join(directory,"games",row.id),provenance.priorGameSources?.[row.id] ?? provenance.sourceDigest,async (event,state) => {
        seq++;
        if (event.type === "init") {
          const expected = await newGame({id:event.initial.id,seed:row.seed,first:row.first,
            kingdom:manifest.kingdom.cards,names:["Player 1","Player 2"]});
          assert.deepEqual(event.initial,expected);
          assert.deepEqual(event.kingdom,manifest.kingdom);
          const opponent = 1-seat;
          assert.deepEqual(event.config.policies[opponent],new MockTransport("money",undefined,row.opponent).policy);
          assert.equal(event.config.transportSources[opponent],"scripted_mock");
          assert.equal(event.config.transportSources[seat],execution.inferenceSource);
          assert.deepEqual(event.config.policies[seat],execution.inferenceSource==="scripted_mock" ? new MockTransport("engine").policy : null);
          assert.equal(event.config.transportKinds[opponent],"mock");
          if (execution.provider) assert.equal(event.config.transportKinds[seat],execution.provider);
          for (const key of ["prices","reflectionCalls","maxCallsPerDecision","maxDecisions","maxTurns","maxInvalids"])
            assert.deepEqual(event.config[key],recorded.init.config[key]);
          if (paired) {
            const sessions = [newSession(row.model,settings),newSession(row.model,settings)];
            if (row.preparation === "notebook_only") sessions[seat] = notebookSession(row.model,settings,notebook.files);
            assert.deepEqual(event.sessions,sessions);
            const starts=pairStarts.get(row.pairId) ?? [];
            starts.push(row);pairStarts.set(row.pairId,starts);
            summary.auditedProbeStarts++;
          }
        }
        if (event.type === "reserve") {
          const frame=state.sessions[event.actor].frame;
          calls.set(event.id,{attemptId:row.id, pairId:row.pairId??null, preparation:row.preparation, id:event.id,
            seat:event.actor, learner:event.actor===seat, source:state.config.transportSources[event.actor],
            requestEvent:seq, phase:state.status, turn:frame?.observation?.turn, decision:frame?.observation?.decision,
            tools:event.body.tools.map(t=>t.name), status:"reserved", reservedMicros:event.amount });
        }
        if (event.type === "response") {
          const c=calls.get(event.id), r=event.response;
          Object.assign(c,{status:r.error?"response_error":"settled",responseEvent:seq,model:r.returnedModel,
            usage:r.usage,costUpperMicros:event.cost,error:r.error, rejectedReply:r.rejectedReply,
            providerSummaries:r.output.filter(i=>i.type==="reasoning").flatMap(i=>i.summary.map(part=>part.text)),
            annotations:r.output.flatMap(i=>i.type==="message"?i.content.filter(v=>v.type==="output_text").map(v=>v.text):[]),
            calls:r.output.filter(i=>i.type==="function_call").map(i=>({name:i.name,arguments:i.arguments}))});
        }
        if (event.type === "pause" && state.pending) calls.get(state.pending.id).pauseReason=event.reason;
        if (event.type === "dispatch") {
          const c=calls.get(event.id), receipt=state.lastReceipt;
          assert.equal(receipt.id,c.id);
          Object.assign(c,{status:receipt.result.error?"rejected":"accepted",dispatchEvent:seq,tool:receipt.name,result:receipt.result});
          const decision=state.trace.at(-1);
          if (decision?.callId===c.id) Object.assign(c,{choices:decision.choices,readsSinceLastMove:decision.memoryReads});
        }
      });
      assert.equal(calls.size,game.callCount);
      assert.equal([...calls.values()].filter(c=>c.responseEvent).length,game.costs.length);
      if (attempt) {
        assert.equal(attempt.calls,game.callCount);
        assert.equal(attempt.runtimeStatus,game.status);
        assert.equal(attempt.costUpperMicros,game.budget.spentUpperMicros);
        if (attempt.result.status==="completed") assert.deepEqual(attempt.result,game.game.result);
      }
      for (const c of calls.values()) {
        summary.reservedCalls++; if(c.responseEvent)summary.settledCalls++;
        if(c.learner)summary.learnerCalls++;
        if(c.status==="rejected" || c.status==="response_error")summary.rejectedCalls++;
        if(!c.dispatchEvent)summary.undispatchedCalls++;
        if(c.learner && ((c.tool==="memory_read" && c.result?.text?.length) ||
            (c.tool==="memory_search" && c.result?.matches?.some(m=>m.text?.length)))) summary.learnerReadsReturningText++;
        await file.writeFile(JSON.stringify(c)+"\n");
      }
      summary.games.push({attemptId:row.id,status:game.status,calls:calls.size,allowanceAtStartMicros:game.config.limitMicros,
        spentUpperMicros:game.budget.spentUpperMicros,pauseOrForfeitReason:game.error});
    }
    for (const starts of pairStarts.values()) if(starts.length===2) {
      summary.auditedPairs++;
      if(starts[0].learnerSeat===starts[0].first) summary.firstPlayerPairs++;
      else summary.secondPlayerPairs++;
    }
    await writeFile(path.join(output,"audit.json"),JSON.stringify(summary,null,2)+"\n",{mode:0o600});
  } catch (error) { await rm(output,{recursive:true,force:true}); throw error; }
  finally { await file.close(); }
  return {output,summary};
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  if(process.argv.length!==3) throw Error("Supply one study directory");
  try {
    const {output,summary}=await auditStudy(path.resolve(process.argv[2]),path.resolve("private/analyses"));
    console.log(JSON.stringify({output,...summary,games:summary.games.length},null,2));
  } catch {
    console.error("Audit failed. Verify the study report and matching complete journals before interpreting results.");
    process.exitCode=1;
  }
}
