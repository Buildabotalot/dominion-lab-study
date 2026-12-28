import path from "node:path";
import { readFile, writeFile, rename, mkdir } from "node:fs/promises";

// Researcher UI export only. Read sanitized per-game reviews, never journals.
export async function exportStudyReplays(directory, report, outputRoot) {
  if (!["model_study", "mock_study"].includes(report.mode)) throw new Error('study_required');
  const source = report.inferenceSource ?? (report.mode === 'mock_study' ? 'scripted_mock' : 'unverified');
  const live = report.mode === 'model_study' && source === 'remote_api';
  const simulated = source === 'injected_http_fixture';
  const games=[];
  for(const row of report.schedule.schedule) {
    const attempt=report.attempts.find(a=>a.id===row.id);
    if(!attempt || attempt.runtimeStatus==='blocked_by_learning_failure')continue;
    const review=JSON.parse(await readFile(path.join(directory,'games',row.id,'review.json'),'utf8'));
    games.push({...review, studyAttempt:{id:row.id,stage:row.stage,preparation:row.preparation,learnerSeat:row.learnerSeat},
      agents:[0,1].map(seat=>({name:seat===row.learnerSeat?row.model:'Scripted opponent',kind:seat!==row.learnerSeat?'mock':live?(report.provider ?? 'openai'):source==='unverified'?'unverified':'mock'}))});
  }
  const archive={id:report.provenance.studyId,createdAt:report.provenance.createdAt,mode:live || source === 'unverified' ? 'model_api':'mock_api',
    inferenceSource:source, harness:report.harness, provider:report.provider,
    status:report.status==='finished'?'completed':'paused',scheduled:report.schedule.schedule.length,games,
    agents:[{name:'Seat 1'},{name:'Seat 2'}],checkpoints:[],costUSD:live || source==='unverified'?report.costUpperUSD:0,costIsUpperBound:true,
    ...(simulated ? {simulatedCostUpperUSD:report.costUpperUSD} : {}),
    disclaimer:(simulated ? 'Injected HTTP simulation; no real model calls or API charges. ' : source === 'unverified' ? 'Execution source is unverified; do not treat this archive as live-model evidence. ' : '')+
      'Study replay archive: the learner changes seats. Aggregate scores here describe seats, not model performance. Use the Memory studies report for paired comparisons, missing attempts and unfinished games.'};
  await mkdir(outputRoot,{recursive:true,mode:0o700});
  const target=path.join(outputRoot,`${archive.id}.json`);
  await writeFile(`${target}.tmp`,JSON.stringify(archive),{mode:0o600}); await rename(`${target}.tmp`,target);
  return archive;
}
