import { args, requireLive } from "./live-mode.js";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { liveStudyConfig } from "../src/live-study-config.js";
import { museAccess, MUSE } from "../src/openrouter.js";
import { StudyRunner } from "../src/study-runner.js";

export function playSummary(row, review) {
  const seat = row.learnerSeat;
  const buys = review.trace.filter(d => d.actor === seat && d.kind === "buy");
  const opening = [1, 2].map(turn => buys.filter(d => d.observation.players[seat].turns + 1 === turn)
    .map(d => ({ coins: d.observation.coins, choice: d.choices[0] })));
  const province = buys.find(d => d.choices.includes("Province"));
  return { id: row.id, pairId: row.pairId, arm: row.preparation, learnerSeat: seat, result: review.result,
    opening, firstProvinceBuyTurn: province ? province.observation.players[seat].turns + 1 : null,
    choicesAfterRetrieval: review.trace.filter(d => d.actor === seat && d.memoryReads.length > 0).length };
}

async function save(dir, filename, data) {
  const dest = path.join(dir, filename);
  await writeFile(dest + ".tmp", JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  await rename(dest + ".tmp", dest);
}

async function run() {
  requireLive("use npm run study:mock");
  if (args.length !== 1) throw Error("Pass a study directory containing manifest.json.");
  const dir = path.resolve(args[0]);
  if (!dir.startsWith(path.resolve("private") + path.sep)) throw Error("Choose a directory under private/.");
  const manifest = liveStudyConfig(JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")), { requireEnabled: true });
  assert.equal(manifest.study.design, "matched_win_series");
  assert.deepEqual(manifest.study.models, [MUSE]);
  assert.equal(manifest.study.kingdomId, "witching-hour");
  assert.deepEqual(manifest.study.opponentFamilies, ["paper_big_smithy"]);
  const key = process.env.OPENROUTER_API_KEY;
  if (!key || !await museAccess(key)) throw Error("Cannot verify OpenRouter key, Muse route and price ceilings. No game request sent.");
  const runner = await StudyRunner.openLive(dir, { manifest, apiKey: key });
  const plays = [];
  let examined = 0;
  try {
    while (true) {
      const report = runner.report();
      await save(dir, "report.json", report);
      for (; examined < report.attempts.length; examined++) {
        const attempt = report.attempts[examined], row = report.schedule.schedule[examined];
        assert.equal(row.id, attempt.id);
        if (attempt.runtimeStatus === "blocked_by_learning_failure") continue;
        const review = JSON.parse(await readFile(path.join(dir, "games", row.id, "review.json"), "utf8"));
        plays.push(playSummary(row, review));
      }
      await save(dir, "play.json", plays);
      const primary = report.analysis.primary[0];
      console.log(`${report.attempts.length}/100 games recorded, ${primary.completedPairs}/50 completed pairs, cost ceiling $${report.costUpperUSD.toFixed(4)}.`);
      if (report.status === "paused" || report.attempts.some(a => a.runtimeStatus !== "protocol_forfeit" &&
          (a.runtimeStatus !== "finished" || a.result.status !== "completed"))) {
        throw Error(report.error || "Incomplete game in ledger, stopped for review.");
      }
      if (report.status === "finished") break;
      if (report.attempts.length === 4) {
        assert.equal(new Set(report.schedule.schedule.slice(0, 4).map(row => row.pairId)).size, 2);
        assert.ok(report.attempts.every(a => a.runtimeStatus === "protocol_forfeit" ||
          (a.checks?.exactReplay && a.checks?.independentScore && a.checks?.conservation)));
        const forecast = report.costUpperUSD * 25;
        console.log(`Four attempts reviewed. Projected 100-game cost ceiling from four games: $${forecast.toFixed(2)}. Authorized run cap: $${report.allowanceUSD.toFixed(2)}.`);
        if (forecast > report.allowanceUSD) throw Error("Preflight projection exceeds this run's allowance. Stopped before game five.");
      }
      await runner.step();
    }
  } finally { await runner.close(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch(error => { console.error(error.message); process.exitCode = 1; });
}
