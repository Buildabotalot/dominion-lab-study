import { spawnSync } from "node:child_process";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
const files = (await readdir("app/test"))
  .filter((f) => f.endsWith(".test.js"))
  .map((f) => "app/test/" + f);
const result = spawnSync(
  process.execPath,
  ["--test", "--test-reporter=tap", ...files],
  { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 },
);
process.stdout.write(result.stdout || "");
process.stderr.write(result.stderr || "");
if (result.status !== 0) process.exit(result.status || 1);
const tests = [...result.stdout.matchAll(/^\s*ok \d+ - (.+)$/gm)].map(
  (m) => m[1],
);
const match = (name) =>
  Number(result.stdout.match(new RegExp(`^# ${name} (\\d+)`, "m"))?.[1] || 0);
// Report the saved live milestone separately from this entirely offline test run.
const liveRows = (await readFile("results/muse-live-pilot.csv", "utf8")).trim().split("\n");
const columns = liveRows.shift().split(",");
const museCompatibilityCompleted = liveRows.some(line => {
  const row = line.split(",");
  return row[columns.indexOf("stage")] === "patched_compatibility" && row[columns.indexOf("result")] === "completed";
});
const inputs = [];
for (const dir of ["app/src", "app/test"])
  for (const f of (await readdir(dir)).sort())
    inputs.push(await readFile(`${dir}/${f}`));
for (const file of [
  "app/web/app.js",
  "app/web/style.css",
  "app/web/index.html",
])
  inputs.push(await readFile(file));
const digest = createHash("sha256");
for (const b of inputs) digest.update(b);
await writeFile(
  "app/web/validation.json",
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      command: "npm run verify",
      passed: match("pass"),
      failed: match("fail"),
      sourceDigest: digest.digest("hex"),
      tests,
      museCompatibilityCompleted,
      limitations: [
        "Only 16 base kingdom cards are implemented; no expansions or four-player mode.",
        "This automated report uses scripted policies and mock providers. It does not measure learning.",
        "Pinned Pyminion checks cover deterministic effect fixtures and complete games in the supported card set. Independent human rules review and an external security audit remain pending.",
        "Scripted agents are trusted code. Arbitrary programs are not sandboxed.",
        "The local server is for one trusted researcher, not public multi-user hosting.",
        "This report covers in-process request handlers. Browser tests run separately.",
        "Chromium acceptance does not establish all-browser/device compatibility or replace manual visual and usability review.",
        "The live Muse compatibility game exercised OpenRouter. These tests do not contact providers.",
        "The hosted dashboard is a saved-results viewer; game execution and human play require the local server.",
      ],
    },
    null,
    2,
  ),
);
