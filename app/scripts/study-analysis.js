import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { analyzeStudy, matchPoints } from "../src/study.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const withText = e => !e.result?.error && ((e.tool === "memory_read" && e.result?.found && e.result.text?.length > 0) ||
  (e.tool === "memory_search" && e.result?.matches?.some(m => m.text?.length > 0)));

export function analyzeNotebookStudy(report, reviews = {}) {
  if (!["model_study", "mock_study"].includes(report?.mode) || report.schedule?.design !== "notebook_transfer" ||
      report.schedule.treatment !== "notebook_only" || report.schedule.baseline !== "fresh" ||
      !Array.isArray(report.schedule.schedule) || !report.schedule.schedule.length || !Array.isArray(report.attempts)) throw new Error("notebook_report_required");
  const schedule = report.schedule.schedule;
  for (const row of schedule) if (!uuid.test(row.id) || !uuid.test(row.pairId) || row.stage !== "probe" ||
      ![0, 1].includes(row.learnerSeat) || ![0, 1].includes(row.first) ||
      !["fresh", "notebook_only"].includes(row.preparation)) throw new Error("invalid_attempt_row");
  const analysis = analyzeStudy({ ...report.schedule, preparations: ["fresh", "notebook_only"] }, report.attempts);
  if (JSON.stringify(analysis) !== JSON.stringify(report.analysis)) throw new Error("inconsistent_study_analysis");
  if (report.active && !schedule.some(row => row.id === report.active.id)) throw new Error("unknown_active_attempt");
  const attempts = new Map(report.attempts.map(a => [a.id, a])), decisions = [];
  const games = schedule.map((row, gameIndex) => {
    const attempt = attempts.get(row.id), review = reviews[row.id], seat = row.learnerSeat;
    const active = report.active?.id === row.id ? report.active : null;
    if (review && (!attempt || JSON.stringify(review.result) !== JSON.stringify(attempt.result) ||
        review.runtimeStatus !== attempt.runtimeStatus || review.first !== row.first || !Array.isArray(review.trace) ||
        review.decisions !== attempt.decisions || review.trace.length !== attempt.decisions)) throw new Error("review_attempt_mismatch");
    const completed = attempt?.result?.status === "completed";
    if (completed && (!attempt.checks?.exactReplay || !attempt.checks?.independentScore || !attempt.checks?.conservation ||
        ![attempt.result.scores, attempt.result.turns].every(xs => Array.isArray(xs) && xs.length === 2 && xs.every(Number.isFinite)))) throw new Error("unvalidated_completed_attempt");
    const trace = review?.trace.filter(d => d.actor === seat), memory = review?.memoryEvents.filter(e => e.actor === seat);
    const annotated = trace?.filter(d => d.decisionNotes?.some(n => typeof n.text === "string" && n.text.trim()));
    const purchases = review?.perspectives[seat].filter(e => e.kind === "buy" && e.player === seat);
    for (const d of trace || []) decisions.push({ attemptId: row.id, pairId: row.pairId, gameIndex: gameIndex + 1,
      preparation: row.preparation, step: d.step, globalTurn: d.turn, kind: d.kind, choices: d.choices,
      notes: (d.decisionNotes || []).map(({ source, text }) => ({ source, text })),
      retrievalReferences: d.memoryReads || [],
      source: `games/${row.id}/review.json#trace/${d.step}` });
    const readSearch = memory?.filter(e => ["memory_read", "memory_search"].includes(e.tool) && !e.result?.error);
    return { id: row.id, pairId: row.pairId, model: row.model, preparation: row.preparation,
      learnerSeat: seat, learnerStarts: seat === row.first, gameIndex: gameIndex + 1,
      runtimeStatus: attempt?.runtimeStatus || active?.runtimeStatus || "unplayed",
      resultStatus: attempt?.result?.status || (active ? "in_progress" : "unplayed"),
      reviewAvailable: !!review, matchPoints: matchPoints(attempt?.result, seat),
      learnerVP: completed ? attempt.result.scores[seat] : null,
      vpMargin: completed ? attempt.result.scores[seat] - attempt.result.scores[1 - seat] : null,
      learnerTurns: completed ? attempt.result.turns[seat] : null,
      totalPlayerTurns: completed ? attempt.result.turns.reduce((a, b) => a + b, 0) : null,
      partialTurns: !completed ? attempt?.result?.turns ?? null : null,
      learnerDecisions: trace?.length ?? null, annotatedDecisions: annotated?.length ?? null,
      annotationCoverage: trace?.length ? annotated.length / trace.length : null,
      memoryReadSearchCalls: readSearch?.length ?? null,
      memoryResponsesWithText: readSearch?.filter(withText).length ?? null,
      decisionsWithReadReferences: trace?.filter(d => d.memoryReads?.length).length ?? null,
      calls: attempt?.callsBySeat?.[seat] ?? null, compactions: attempt?.compactionsBySeat?.[seat] ?? null,
      inputTokens: attempt?.usageBySeat?.[seat]?.inputTokens ?? null,
      outputTokens: attempt?.usageBySeat?.[seat]?.outputTokens ?? null,
      wholeAttemptCostUpperUSD: attempt ? attempt.costUpperMicros / 1000000 : null,
      firstThreePurchases: purchases?.slice(0, 3).map(e => ({ card: e.card, globalTurn: e.turn })) ?? null,
      firstProvinceGlobalTurn: purchases?.find(e => e.card === "Province")?.turn ?? null };
  });
  const pairs = analysis.comparisons.map(pair => {
    const rows = games.filter(g => g.pairId === pair.pairId), fresh = rows.find(g => g.preparation === "fresh"), notebook = rows.find(g => g.preparation === "notebook_only");
    const difference = key => fresh[key] === null || notebook[key] === null ? null : notebook[key] - fresh[key];
    return { pairId: pair.pairId, learnerSeat: pair.seat, freshId: fresh.id, notebookId: notebook.id,
      matchPointDifference: pair.difference, missingOutcomeBounds: [pair.lower, pair.upper],
      vpMarginDifference: difference("vpMargin"), learnerTurnsDifference: difference("learnerTurns"),
      totalPlayerTurnsDifference: difference("totalPlayerTurns"),
      freshOpening: fresh.firstThreePurchases, notebookOpening: notebook.firstThreePurchases };
  });
  const arms = ["fresh", "notebook_only"].map(preparation => {
    const rows = games.filter(g => g.preparation === preparation), complete = rows.filter(g => g.matchPoints !== null);
    const available = rows.filter(g => g.reviewAvailable);
    const decisionCount = available.reduce((n, g) => n + g.learnerDecisions, 0);
    return { preparation, scheduled: rows.length, completed: complete.length, reviewsAvailable: available.length,
      meanMatchPoints: mean(complete.map(g => g.matchPoints)), meanVP: mean(complete.map(g => g.learnerVP)),
      meanLearnerTurns: mean(complete.map(g => g.learnerTurns)), meanTotalPlayerTurns: mean(complete.map(g => g.totalPlayerTurns)),
      annotationCoverage: decisionCount ? available.reduce((n, g) => n + g.annotatedDecisions, 0) / decisionCount : null,
      memoryResponsesWithText: available.length ? available.reduce((n, g) => n + g.memoryResponsesWithText, 0) : null };
  });
  return { version: "notebook-analysis-1", mode: report.mode, status: report.status,
    inferenceSource: report.inferenceSource ?? (report.mode === "mock_study" ? "scripted_mock" : "unverified"),
    activeAttempt: report.active ? { id: report.active.id, runtimeStatus: report.active.runtimeStatus, error: report.active.error } : null,
    provenance: { studyId: report.provenance?.studyId,
    sourceDigest: report.provenance?.sourceDigest, configDigest: report.provenance?.configDigest,
    notebookDigest: report.provenance?.notebook?.digest }, analysis, arms, pairs, games, decisions,
    diagnostics: { reviewsMissing: games.filter(g => attempts.has(g.id) && !g.reviewAvailable).map(g => g.id),
      annotationsAbsent: games.filter(g => g.reviewAvailable && g.learnerDecisions > 0 && !g.annotatedDecisions).map(g => g.id) },
    limitations: ["Five pairs from one notebook are a feasibility study, not independent training lineages or a model ranking.",
      "Raw traces include optional supplied annotations, not private reasoning. Missing annotations are reported, never invented.",
      "Retrieval, annotation and opening differences are descriptive; they do not identify why an action or outcome changed.",
      "Read/search counts cover the whole attempt, including reflection. Decision references can include empty reads in older runtimes.",
      "Turn/VP means use completed games only; all missing or truncated attempts remain in the ledger and primary bounds.",
      "Mock token counters, charges and results are synthetic. Live charges are conservative accounting ceilings.",
      "Report/review consistency is checked; this analysis is not a second replay or an authenticity certificate."] };
}

export function gamesCSV(games) {
  const columns = ["id", "pairId", "model", "preparation", "learnerSeat", "runtimeStatus", "resultStatus", "matchPoints", "learnerVP", "vpMargin", "learnerTurns", "totalPlayerTurns", "learnerDecisions", "annotatedDecisions", "annotationCoverage", "memoryReadSearchCalls", "memoryResponsesWithText", "calls", "compactions", "inputTokens", "outputTokens", "wholeAttemptCostUpperUSD"];
  const cell = value => {
    let text = value == null ? "" : String(value);
    if (/^[=+\-@\t\r]/.test(text) && typeof value !== "number") text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  return [columns.map(cell).join(","), ...games.map(g => columns.map(k => cell(g[k])).join(","))].join("\n") + "\n";
}
async function main() {
  if (process.argv.length !== 4 || process.argv[2] !== "--study") throw new Error("study_directory_required");
  const directory = path.resolve(process.argv[3]), reportRaw = await readFile(path.join(directory, "report.json"), "utf8");
  const report = JSON.parse(reportRaw), reviews = {};
  analyzeNotebookStudy(report); // Validate IDs and the attempt ledger before constructing paths.
  for (const attempt of report.attempts) {
    try { reviews[attempt.id] = JSON.parse(await readFile(path.join(directory, "games", attempt.id, "review.json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const result = analyzeNotebookStudy(report, reviews), { decisions, ...summary } = result;
  summary.reportDigest = createHash("sha256").update(reportRaw).digest("hex");
  summary.analyzerDigest = createHash("sha256").update(await readFile(new URL(import.meta.url))).digest("hex");
  const output = path.resolve("private", "analyses", createHash("sha256").update(reportRaw + summary.analyzerDigest).digest("hex"));
  await mkdir(output, { recursive: true, mode: 0o700 });
  await writeFile(path.join(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });
  await writeFile(path.join(output, "games.csv"), gamesCSV(result.games), { mode: 0o600 });
  await writeFile(path.join(output, "decisions.jsonl"), decisions.map(d => JSON.stringify(d)).join("\n") + "\n", { mode: 0o600 });
  console.log(JSON.stringify({ output, mode: result.mode, scheduled: result.games.length, completePairs: result.pairs.filter(p => p.matchPointDifference !== null).length,
    reviewsMissing: result.diagnostics.reviewsMissing.length, decisionRecords: decisions.length,
    disclaimer: "Researcher-only descriptive analysis. No new inference or causal reasoning claim." }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(() => {
  console.error("Study analysis failed: check the notebook study report and matching per-game reviews. No provider calls were made."); process.exitCode = 1;
});
