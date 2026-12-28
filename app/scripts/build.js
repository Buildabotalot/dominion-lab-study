import { mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
const report = JSON.parse(await readFile("app/web/validation.json", "utf8"));
const digest = createHash("sha256");
for (const dir of ["app/src", "app/test"])
  for (const f of (await readdir(dir)).sort())
    digest.update(await readFile(`${dir}/${f}`));
for (const file of [
  "app/web/app.js",
  "app/web/style.css",
  "app/web/index.html",
])
  digest.update(await readFile(file));
if (report.failed !== 0 || report.sourceDigest !== digest.digest("hex"))
  throw new Error("Validation is missing or stale. Run npm run verify first.");
const demo = JSON.parse(await readFile("app/web/demo.json", "utf8"));
if (
  demo.run.games.length !== 10 ||
  demo.run.games.some((g) => !g.checks.exactReplay)
)
  throw new Error("Generate and validate the ten-game demo first.");
if (demo.sourceDigest !== report.sourceDigest)
  throw new Error(
    "The saved example does not match the validated source. Run npm run demo.",
  );
await mkdir("dist", { recursive: true });
const html = await readFile("app/web/index.html", "utf8"),
  css = await readFile("app/web/style.css", "utf8"),
  js = await readFile("app/web/app.js", "utf8");
const data = JSON.stringify({ demo, validation: report }).replaceAll(
  "<",
  "\\u003c",
);
const standalone = html
  .replace(/<link\b[^>]*href="style\.css"[^>]*>/, () => `<style>${css}</style>`)
  .replace(
    /<script\b[^>]*src="app\.js"[^>]*><\/script>/,
    () =>
      `<script>window.__DOMINION_EMBED=${data};</script><script type="module">${js}</script>`,
  );
if (
  !standalone.includes("window.__DOMINION_EMBED=") ||
  !standalone.includes(`<style>${css}`)
)
  throw new Error(
    "Standalone HTML injection failed; do not publish missing assets.",
  );
await writeFile("dist/index.html", standalone);
// Only an explicit public asset allowlist is packaged: no source, seeds or snapshots.
for (const entry of await readdir("dist"))
  if (entry !== "index.html")
    await rm(`dist/${entry}`, { recursive: true, force: true });
console.log(
  "Built saved-results dashboard. The rules engine and all private randomness remain server-side.",
);
