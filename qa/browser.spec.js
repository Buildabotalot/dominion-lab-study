import { test, expect } from "@playwright/test";
import { choose, Memory } from "../app/src/agents.js";
import { createStudySchedule, publicSchedule, analyzeStudy } from "../app/src/study.js";
import { readFile } from "node:fs/promises";

test("study report import is local, preserves missing outcomes and fits a narrow viewport", async ({ page }) => {
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/#studies");
  await expect(page.locator("#study-file")).toBeVisible();
  const manifest = createStudySchedule({ models: ["gpt-6.1-sol"], lineages: 1, learningGames: 2, preparations: ["fresh", "live_experienced"] });
  const attempts = manifest.schedule.slice(0, -1).map((r) => ({ id: r.id, result: { status: "completed", winners: [r.learnerSeat] }, callsBySeat: [2, 3], parentUnchanged: true }));
  const report = { mode: "mock_study", schedule: publicSchedule(manifest), attempts, analysis: analyzeStudy(manifest, attempts), apiSpendUSD: 0 };
  report.provenance = { studyId: "browser-fixture", sourceDigest: "a".repeat(64), configDigest: "b".repeat(64), specification: { kingdomId: "witching-hour", maxTurns: 160 } };
  const requests = []; page.on("request", (r) => requests.push(r.url()));
  await page.locator("#study-file").setInputFiles({ name: "report.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)) });
  await expect(page.locator("[data-study-attempt]")).toHaveCount(10);
  await expect(page.locator("#content")).toContainText("Not recorded");
  await expect(page.locator("#content")).toContainText("not statistical uncertainty");
  expect(requests).toEqual([]);
  await page.getByText("Study configuration and provenance", { exact: true }).click();
  await expect(page.locator("#content")).toContainText("browser-fixture");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await page.locator("#close-study").click();
  await expect(page.locator("[data-study-attempt]")).toHaveCount(0);
  delete report.apiSpendUSD;
  Object.assign(report, { mode: "model_study", inferenceSource: "remote_api", costIsUpperBound: true, costUpperUSD: 1.25, allowanceUSD: 5, reservedUSD: 0.1,
    active: { id: manifest.schedule.at(-1).id, runtimeStatus: "paused" }, error: "uncertain_provider_charge" });
  await page.locator("#study-file").setInputFiles({ name: "live-fixture.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)) });
  await expect(page.locator("#content")).toContainText("Live model study");
  await expect(page.locator("#content")).toContainText("$1.25");
  await expect(page.locator("#content")).toContainText("In progress · paused");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  report.inferenceSource = "injected_http_fixture";
  await page.locator("#study-file").setInputFiles({ name: "simulation.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)) });
  await expect(page.locator("#content")).toContainText("Injected HTTP simulation");
  await expect(page.locator("#content")).toContainText("Simulated cost ceiling");
  await expect(page.locator("#content")).not.toContainText("Live model study");
  delete report.inferenceSource;
  await page.locator("#study-file").setInputFiles({ name: "legacy.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)) });
  await expect(page.locator("#content")).toContainText("Execution source unverified");
  await expect(page.locator("#content")).not.toContainText("Live model study");
  expect(requests).toEqual([]);
  expect(errors).toEqual([]);
});

test("saved results, keyboard navigation, memory records and narrow layout", async ({ page }) => {
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await page.locator('#run-select').selectOption('demo');
  await expect(page.locator("[data-game]")).toHaveCount(10);
  await page.locator('[data-game="0"]').focus(); await page.keyboard.press("Enter");
  const demo = JSON.parse(await readFile(new URL('../app/web/demo.json', import.meta.url), 'utf8'));
  await expect(page.locator("#content")).toContainText(demo.run.mode === 'mock_api' ? 'FREE API MOCK' : 'SCRIPTED RULE EXPLANATION');
  await page.locator("#replay-kind").selectOption("buy");
  await expect(page.locator("#content")).toContainText("matching decisions");
  await page.locator("#next").click();
  await expect(page.locator("#replay-kind")).toHaveValue("buy");
  await page.locator('[data-detail-tab="memory"]').click();
  await expect(page.locator("#content")).toContainText(demo.run.mode === 'mock_api' ? 'Memory tools and compaction' : 'Persistence is implemented');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("link", { name: "Validation", exact: false }).click();
  await expect(page.locator("#content")).toContainText("Trust is a test suite");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await page.goto("/#play");
  await page.locator("#kingdom").selectOption("witching-hour");
  await expect(page.locator("#kingdom")).toBeFocused();
  await expect(page.locator(".kingdom-preview")).toContainText("Witch");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test('notebook study opens real HTTP replays, rejects stale summaries and keeps private text inert', async ({ page }) => {
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const report = JSON.parse(await readFile(new URL('../private/browser-fixtures/notebook-report.json', import.meta.url), 'utf8'));
  await page.goto('/#studies');
  await expect(page.locator('#study-file')).toBeVisible();
  const requests = []; page.on('request', r => requests.push(r.url()));
  const upload = value => page.locator('#study-file').setInputFiles({ name: 'notebook.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  await upload(report);
  await expect(page.locator('[data-study-pair]')).toHaveCount(5);
  await expect(page.locator('[data-study-attempt]')).toHaveCount(10);
  await expect(page.locator('#content')).toContainText('Not estimable');
  expect(requests).toEqual([]);
  const bad = structuredClone(report); bad.analysis.primary[0].completePairMean = 1;
  await upload(bad);
  await expect(page.locator('#notice')).toContainText('does not match attempts');
  await expect(page.locator('[data-study-pair]')).toHaveCount(5);
  await page.setViewportSize({ width: 390, height: 844 });
  const layout = await page.evaluate(() => ({ fits: document.documentElement.scrollWidth <= innerWidth + 1,
    width: document.documentElement.scrollWidth, viewport: innerWidth,
    overflowing: [...document.querySelectorAll('#content *')].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('.table-wrap, pre')).slice(0, 5).map(e => ({ tag: e.tagName, class: e.className, width: e.getBoundingClientRect().width })) }));
  expect(layout.fits, JSON.stringify(layout)).toBe(true);
  const row = report.schedule.schedule.find(r => r.preparation === 'notebook_only');
  const loaded = page.waitForResponse(r => r.url().endsWith(`/api/runs/${report.provenance.studyId}`));
  await page.locator(`[data-study-game="${row.id}"]`).click();
  expect((await loaded).status()).toBe(200);
  await expect(page.locator('#content')).toContainText('FREE API MOCK');
  await page.locator('[data-detail-tab="memory"]').click();
  await expect(page.locator('#content')).toContainText('Synthetic browser fixture');
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test('an unavailable run archive does not disable local human play', async ({ page }) => {
  await page.route('**/api/runs', route => route.abort());
  await page.goto('/#play');
  await expect(page.locator('#new-play')).toBeVisible();
  await page.locator('#new-play').click();
  await expect(page.locator('#submit-action')).toBeVisible();
});

test('the standalone HTML opens saved games and studies without a running app connection', async ({ page }) => {
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(new URL('../dist/index.html', import.meta.url).href);
  await expect(page.locator('[data-game]')).toHaveCount(10);
  await expect(page.locator('#run')).toBeDisabled();
  await page.locator('[data-game="0"]').click();
  await expect(page.locator('[data-detail-tab="memory"]')).toBeVisible();
  await page.getByRole('link', { name: 'Memory studies', exact: false }).click();
  await expect(page.locator('#study-file')).toBeVisible();
  const content = await readFile(new URL('../private/browser-fixtures/notebook-report.json', import.meta.url));
  await page.locator('#study-file').setInputFiles({ name: 'study.json', mimeType: 'application/json', buffer: content });
  await expect(page.locator('[data-study-pair]')).toHaveCount(5);
  await expect(page.locator('[data-study-game]').first()).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});

test("real HTTP rejects private paths, cross-site requests and unauthenticated seats", async ({ request }) => {
  for (const path of ["/app/src/engine.js", "/private/runtime/", "/api/model-runtime", "/api/memory", "/.env"])
    expect((await request.get(path)).status()).toBe(404);
  expect((await request.post("/api/play", { data: { kingdom: "first-game" }, headers: { Origin: "https://example.invalid" } })).status()).toBe(403);
  const created = await (await request.post("/api/play", { data: { kingdom: "first-game" } })).json();
  expect((await request.get(`/api/play/${created.id}`)).status()).toBe(403);
  const own = await request.get(`/api/play/${created.id}`, { headers: { "X-Seat-Token": created.token } });
  const data = await own.json();
  expect(data.view.players[1].hand).toBeUndefined();
  expect(JSON.stringify(data)).not.toMatch(/"(?:rng|seed|ledger|initial|requests)"/);
});

test("a human-seat game completes through browser controls with reconnect and repeat submission", async ({ page }) => {
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/#play");
  await page.locator("#kingdom").selectOption("witching-hour");
  const created = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/play"));
  await page.locator("#new-play").click();
  let table = await (await created).json();
  let repeated = false, attackSeen = false;
  for (let i = 0; !table.view.result && !table.stopped && i < 2000; i++) {
    const d = table.view.decision;
    expect(d).not.toBeNull();
    await expect(page.locator(".choice-list")).toHaveAttribute("data-decision-id", d.id);
    attackSeen ||= d.kind === "reaction";
    const answer = choose(table.view, table.events, new Memory(), "money");
    for (const id of answer.selection) {
      await page.locator(`[data-choice="${id}"]`).click();
      await expect(page.locator(`[data-choice="${id}"]`)).toBeFocused();
    }
    const response = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith(`/api/play/${table.id}/act`));
    await page.locator("#submit-action").click();
    const received = await response, payload = received.request().postDataJSON();
    table = await received.json();
    if (!repeated) {
      const same = await page.evaluate(async ({ payload, id }) => {
        const { token } = JSON.parse(sessionStorage.getItem("dominion-play"));
        return (await fetch(`/api/play/${id}/act`, { method: "POST", headers: { "Content-Type": "application/json", "X-Seat-Token": token }, body: JSON.stringify(payload) })).json();
      }, { payload, id: table.id });
      expect(same).toEqual(table); repeated = true;
      // A single failed reconnect must not destroy the seat token or offer a re-deal.
      await page.route(`**/api/play/${table.id}`, (route) => route.abort(), { times: 1 });
      await page.reload();
      await expect(page.locator("#refresh-play")).toHaveText("Reconnect to saved game");
      await expect(page.locator("#new-play")).toHaveCount(0);
      const restored = page.waitForResponse((r) => r.request().method() === "GET" && r.url().endsWith(`/api/play/${table.id}`));
      await page.locator("#refresh-play").click();
      expect(await (await restored).json()).toEqual(table);
      if (!table.view.result) await expect(page.locator("#submit-action")).toBeVisible();
    }
  }
  expect(table.stopped).toBeNull();
  expect(table.view.result?.status).toBe("completed");
  // An attack must actually have occurred; a quiet game cannot pass this coverage gate.
  expect(attackSeen).toBe(true);
  await expect(page.locator("#content")).toContainText("Final VP:");
  expect(errors).toEqual([]);
});

test("custom kingdom play and memory configuration download work on a narrow screen", async ({ page }) => {
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#play");
  await page.locator("#kingdom").selectOption("custom");
  await page.locator('[data-kingdom-picker="kingdom"][value="Cellar"]').uncheck();
  await expect(page.locator("#new-play")).toBeDisabled();
  await page.locator('[data-kingdom-picker="kingdom"][value="Witch"]').check();
  await page.locator("#play-opponent").selectOption("money");
  await page.locator("#play-first").selectOption("1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  const created = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/play"));
  await page.locator("#new-play").click();
  const table = await (await created).json();
  expect(table.view.kingdom).toContain("Witch");
  expect(table.view.kingdom).not.toContain("Cellar");
  await expect(page.locator(".opponent-panel h2")).toHaveText("Money + Smithy");
  await page.goto("/#studies");
  await page.locator("#study-kingdom").selectOption("custom");
  await page.locator("#study-maxInputTokens").fill("16000");
  await page.locator("#study-maxInputTokens").press("Tab");
  await expect(page.locator("#download-study")).toBeDisabled();
  await page.locator("#study-compactAtTokens").fill("8000");
  await page.locator("#study-compactAtTokens").press("Tab");
  await expect(page.locator("#download-study")).toBeEnabled();
  const requests = []; page.on("request", (r) => requests.push(r.url()));
  const downloaded = page.waitForEvent("download");
  await page.locator("#download-study").click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe("dominion-study.json");
  const stream = await file.createReadStream(), chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const config = JSON.parse(Buffer.concat(chunks).toString());
  expect(config.kingdomCards).toHaveLength(10);
  expect(config.maxInputTokens).toBe(16000); expect(config.compactAtTokens).toBe(8000);
  expect(requests).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(errors).toEqual([]);
});
