import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import vm from "node:vm";
import { CARDS, KINGDOMS } from "../src/cards.js";
import { newGame, observe, history, applyAction } from "../src/engine.js";
import { createHandler } from "../src/server.js";
import { choose, Memory } from "../src/agents.js";
import { createStudySchedule, createNotebookSchedule, publicSchedule, analyzeStudy } from "../src/study.js";
import { studyConfig } from "../src/study-config.js";

async function ui({ runtime = false, local = false, failRunList = false, multipleDecisions = false, loseResponse = false, seriesGate = null, studyReplay = null, transport = null, storage = new Map() } = {}) {
  const source = await readFile(
    new URL("../web/app.js", import.meta.url),
    "utf8",
  );
  const handlers = {},
    windows = {},
    elements = new Map(),
    payload = "<img src=x onerror=alert(1)>";
  const requests = [], downloads = [], blobs = new Map();
  let gameState = null, responseLost = false;
  const table = () => ({ id: gameState.id, token: "fixture-seat-token", view: observe(gameState, 0), events: history(gameState, 0), stopped: null });
  async function emit(name, event) {
    for (const listener of handlers[name] || []) await listener(event);
  }
  const element = (key) => {
    if (!elements.has(key))
      elements.set(key, {
        innerHTML: "",
        textContent: "",
        hidden: false,
        dataset: {},
        classList: {
          toggle() {},
          contains() {
            return false;
          },
        },
        focus() {},
        showModal() {},
        close() {},
      });
    return elements.get(key);
  };
  const observation = {
    actions: 1,
    buys: 1,
    coins: 0,
    players: [{ hand: ["Copper"], deckCount: 5 }, { handCount: 5 }],
  };
  const game = {
    id: "game",
    kingdom: KINGDOMS[0],
    first: 0,
    result: {
      status: "completed",
      scores: [12, 6],
      turns: [10, 10],
      winners: [0],
      reason: "province_empty",
      decks: [{ Province: 2 }, { Province: 1 }],
    },
    decisions: 1,
    trace: [
      {
        turn: 1,
        actor: 0,
        kind: "buy",
        prompt: "Buy a card",
        choices: ["Silver"],
        rationale: payload,
        observation,
        eventRange: [0, 1],
      },
    ],
    perspectives: [[], []],
    timeline: [
      { turn: 0, scores: [3, 3] },
      { turn: 20, scores: [12, 6] },
    ],
    finalMemories: [{ "record.txt": payload }, {}],
  };
  const run = {
    id: "fixture",
    status: "completed",
    agents: [{ name: "Engine Builder" }, { name: "Money + Smithy" }],
    games: [game],
    scheduled: 10,
  };
  if (runtime) {
    run.mode = runtime === "model" ? "model_api" : "mock_api"; run.inferenceSource = runtime === "model" ? "remote_api" : "scripted_mock"; run.disclaimer = "Free API mock; no live model result.";
    game.trace[0].annotationType = runtime === "model" ? "model_action" : "mock_provider";
    game.trace[0].annotationCaveat = "Unverified self-report: " + payload;
    game.memoryEvents = [{ actor: 0, tool: "memory_write", args: { name: "note.txt", text: payload }, result: { ok: true }, before: null, after: payload }];
  }
  if (multipleDecisions) {
    game.trace.push({ ...game.trace[0], turn: 2, actor: 1, kind: "action", choices: ["Smithy"],
      observation: { ...observation, players: [{ handCount: 5 }, { hand: ["Smithy"], deckCount: 5 }] } });
    game.trace.push({ ...game.trace[0], turn: 3, choices: ["Gold"] });
    game.decisions = game.trace.length;
  }
  const context = vm.createContext({
    document: {
      createElement: () => ({ click() { downloads.push({ name: this.download, blob: blobs.get(this.href) }); } }),
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener: (name, fn) => (handlers[name] ??= []).push(fn),
    },
    window: {
      addEventListener: (name, fn) => (windows[name] = fn),
      scrollTo() {},
    },
    location: { hash: "" },
    sessionStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
    setTimeout,
    crypto,
    Blob,
    URL: { createObjectURL(blob) { const id = `blob:${blobs.size}`; blobs.set(id, blob); return id; }, revokeObjectURL(id) { blobs.delete(id); } },
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      if (failRunList && url === '/api/runs') throw new Error('archive_unavailable_fixture');
      if (transport) return transport(url, options);
      let value = { error: "offline" }, status = 200;
      if (url === "/api/status") {
        status = local ? 200 : 404;
        if (local) value = { local: true, cards: CARDS, kingdoms: KINGDOMS };
      } else if (url === "/api/runs") value = options.body === undefined ? [] : { ...run, id: "active-fixture", mode: "scripted", status: "running", games: [] };
      else if (studyReplay && url === `/api/runs/${studyReplay.studyId}`) value = {
        ...run, id: studyReplay.studyId, mode: 'mock_api', games: [{ ...game, studyAttempt: { id: studyReplay.attemptId } }],
      };
      else if (url === "/api/runs/active-fixture/next" && seriesGate) {
        seriesGate.started();
        await seriesGate.release;
        value = { ...run, id: "active-fixture", mode: "scripted", status: "running", games: [game] };
      }
      else if (url === "demo.json") value = { run, cards: CARDS, kingdoms: KINGDOMS };
      else if (url === "validation.json") value = { passed: 1, failed: 0, tests: ["Fixture check"], limitations: [], generatedAt: "2026-11-06", command: "test" };
      else if (url === "/api/play" && local) {
        const kingdom = KINGDOMS.find((k) => k.id === JSON.parse(options.body).kingdom);
        gameState = await newGame({ kingdom: kingdom.cards, names: ["You", "Engine Builder"], seed: "ui-fixture" });
        value = table();
      } else if (gameState && url === `/api/play/${gameState.id}/act`) {
        gameState = (await applyAction(gameState, 0, JSON.parse(options.body))).state;
        if (loseResponse && !responseLost) { responseLost = true; throw new Error("response_lost_fixture"); }
        value = table();
      } else if (gameState && url === `/api/play/${gameState.id}`) value = table();
      return { ok: status < 400, status, json: async () => structuredClone(value) };
    },
  });
  vm.runInContext(
    source.replace(/init\(\);\s*$/, "globalThis.ready = init();"),
    context,
  );
  await context.ready;
  return {
    html: () => element("#content").innerHTML,
    context,
    windows,
    requests,
    downloads,
    storage,
    table: () => JSON.parse(vm.runInContext("JSON.stringify(play)", context)),
    game: () => gameState,
    notice: () => element("#notice").textContent,
    change: (id, value) => emit("change", { target: { id, value } }),
    toggleCard: (picker, value) => emit("change", { target: { dataset: { kingdomPicker: picker }, value } }),
    openStudy: (value, size = 10000) => emit("change", { target: { id: "study-file", files: [{ size, text: async () => typeof value === "string" ? value : JSON.stringify(value) }] } }),
    click: async (dataset = {}, id = "") => {
      const target = { dataset, id, classList: { contains: () => false } };
      await emit("click", { target: { closest: () => target } });
    },
  };
}
test("UI rendering: real results are labeled scripted, paid execution is disabled, and saved-view controls are explicit", async () => {
  const page = await ui();
  assert.match(page.html(), /scripted bots use the same rules/);
  assert.match(page.html(), /Paid model execution is disabled/);
  assert.match(page.html(), /id="run" disabled/);
  assert.match(page.html(), /First principles/);
});
test("UI security: replay annotations and memory contents render as text, never executable HTML", async () => {
  const page = await ui();
  await page.click({ game: "0" });
  assert.match(page.html(), /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!page.html().includes("<img src=x"));
  await page.click({ detailTab: "memory" });
  assert.match(page.html(), /&lt;img/);
  assert.ok(!page.html().includes("<img src=x"));
});
test("UI navigation: validation, local-play instructions, and architecture routes render", async () => {
  const page = await ui();
  for (const [hash, text] of [
    ["#validation", "Trust is a test suite."],
    ["#studies", "Does experience transfer?"],
    ["#play", "Play and run new games"],
    ["#architecture", "A small, explicit boundary."],
  ]) {
    page.context.location.hash = hash;
    page.windows.hashchange();
    assert.ok(page.html().includes(text));
  }
});

function studyFixture() {
  const manifest = createStudySchedule({ models: ["gpt-6.1-sol"], lineages: 1, learningGames: 2, preparations: ["fresh", "live_experienced"] });
  const attempts = manifest.schedule.slice(0, -1).map((row, i) => ({ id: row.id, runtimeStatus: "finished",
    result: i === 0 ? { status: "truncated", winners: [] } : { status: "completed", winners: [row.learnerSeat] },
    callsBySeat: [20, 30], parentUnchanged: row.stage === "probe" ? true : null }));
  return { mode: "mock_study", status: "running", schedule: publicSchedule(manifest), attempts,
    analysis: analyzeStudy(manifest, attempts), apiSpendUSD: 0, disclaimer: "Fixed scripts." };
}

test("UI study report shows all scheduled attempts, failures and incomplete pairs without uploading data", async () => {
  const page = await ui();
  page.context.location.hash = "#studies"; page.windows.hashchange();
  const requests = page.requests.length, report = studyFixture();
  report.provenance = { studyId: "public-study-id", sourceDigest: "source-hash", configDigest: "config-hash", seed: "PRIVATE_CANARY",
    specification: { kingdomId: "witching-hour", maxTurns: 160, secret: "PRIVATE_CANARY" } };
  report.schedule.schedule[0].model = '<img src=x onerror=alert(1)>';
  await page.openStudy(report);
  assert.equal(page.requests.length, requests);
  assert.equal((page.html().match(/data-study-attempt=/g) || []).length, 10);
  assert.match(page.html(), /Familiar opponent/); assert.match(page.html(), /Newly sampled opponent/);
  assert.match(page.html(), /truncated/); assert.match(page.html(), /Not recorded/);
  assert.match(page.html(), /8<\/div><div class="stat-caption">Official completed outcomes only/);
  assert.match(page.html(), /Missing-outcome bounds/); assert.match(page.html(), /not statistical uncertainty/);
  assert.match(page.html(), /Free fixed policies/);
  assert.match(page.html(), /Study configuration and provenance/);
  assert.match(page.html(), /source-hash/); assert.match(page.html(), /maxTurns/);
  assert.doesNotMatch(page.html(), /PRIVATE_CANARY/);
  assert.match(page.html(), /&lt;img/); assert.ok(!page.html().includes('<img src=x'));
  await page.click({}, "close-study");
  assert.doesNotMatch(page.html(), /data-study-attempt=/);
});

test("UI study import rejects private schedules, malformed summaries and duplicate attempts, preserving the prior report", async () => {
  const page = await ui();
  page.context.location.hash = "#studies"; page.windows.hashchange();
  const good = studyFixture(); await page.openStudy(good);
  const cases = [
    (r) => { r.schedule.schedule[0].seed = 'PRIVATE_CANARY'; },
    (r) => { r.attempts[1] = r.attempts[0]; },
    (r) => { r.analysis.primary = [null]; },
    (r) => { r.attempts[1].result.winners = [9]; },
    (r) => { r.analysis.contrast = 'live_experienced_minus_public_data_prepared'; },
    (r) => { r.mode = 'model_study'; },
    (r) => { r.analysis.primary[0].completePairMean = 0.75; },
    (r) => { r.analysis.primary[0].completedPairs = 0; },
    (r) => { r.analysis.missing = 0; },
    (r) => { r.schedule.schedule[3].pairId = r.schedule.schedule[2].pairId + '-split'; },
    (r) => { r.schedule.schedule[2].first = 1-r.schedule.schedule[3].first; },
  ];
  for (const mutate of cases) {
    const bad = structuredClone(good); mutate(bad); await page.openStudy(bad);
    assert.match(page.notice(), /Could not open study:/);
    assert.equal((page.html().match(/data-study-attempt=/g) || []).length, 10);
    assert.doesNotMatch(page.html(), /PRIVATE_CANARY/);
  }
  await page.openStudy(good, 5 * 1024 * 1024 + 1);
  assert.match(page.notice(), /exceeds 5 MiB/);
  await page.openStudy('{bad json'); assert.match(page.notice(), /Could not open study:/);
});
test("UI runtime records label mocks honestly and escape memory tool arguments and diffs", async () => {
  const page = await ui({ runtime: true });
  assert.match(page.html(), /Free API mock; no live model result/);
  await page.click({ game: "0" });
  assert.match(page.html(), /FREE API MOCK · NOT MODEL REASONING/);
  await page.click({ detailTab: "memory" });
  assert.match(page.html(), /Memory tools and compaction/);
  assert.match(page.html(), /&lt;img/); assert.ok(!page.html().includes("<img src=x"));
});

test("UI model annotations show their caveat and escape supplied text", async () => {
  const page = await ui({ runtime: "model" });
  await page.click({ game: "0" });
  assert.match(page.html(), /MODEL ACTION RECORD/);
  assert.match(page.html(), /Unverified self-report: &lt;img/);
  assert.ok(!page.html().includes("<img src=x"));
});

test("UI kingdom preview works in saved mode and explains how to enable local play", async () => {
  const page = await ui();
  page.context.location.hash = "#play"; page.windows.hashchange();
  assert.match(page.html(), /id="new-play" disabled/);
  assert.match(page.html(), /npm start/);
  await page.change("kingdom", "witching-hour");
  assert.match(page.html(), /value="witching-hour" selected/);
  assert.match(page.html(), /class="card-rules"/);
  assert.match(page.html(), /Witching hour/);
  assert.equal(page.requests.filter((r) => r.url === "/api/play").length, 0);
});

test("UI replay filters navigate matching decisions and handle an empty result", async () => {
  const page = await ui({ multipleDecisions: true });
  await page.click({ game: "0" });
  await page.change("replay-kind", "buy");
  assert.match(page.html(), /2 matching decisions/);
  await page.click({}, "next");
  assert.match(page.html(), /class="chosen">Gold/);
  assert.match(page.html(), /2 \/ 2 · step 3/);
  await page.change("replay-player", "1");
  assert.match(page.html(), /No matching decisions/);
  await page.click({}, "replay-reset");
  assert.match(page.html(), /3 matching decisions/);
  assert.match(page.html(), /class="chosen">Silver/);
});

test("UI local play creates the selected kingdom and submits only the confirmed choice", async () => {
  const page = await ui({ local: true });
  page.context.location.hash = "#play"; page.windows.hashchange();
  await page.change("kingdom", "witching-hour");
  await page.click({}, "new-play");
  assert.deepEqual(page.game().kingdom, KINGDOMS.find((k) => k.id === "witching-hour").cards);
  assert.match(page.html(), /Across the table|ACROSS THE TABLE/);
  const option = page.game().pending.options.find((o) => o.card);
  await page.click({ choice: option.id });
  assert.match(page.html(), /Confirm Copper/);
  await page.click({}, "clear-selection");
  assert.equal(page.game().ledger.length, 0);
  await page.click({ choice: option.id });
  await page.click({}, "submit-action");
  assert.equal(page.game().ledger.length, 1);
  assert.deepEqual(page.game().ledger[0].request.selection, [option.id]);
  assert.match(page.html(), /Nothing selected/);
});

test("UI refresh after a lost response restores the accepted move without re-dealing", async () => {
  const page = await ui({ local: true, loseResponse: true });
  page.context.location.hash = "#play"; page.windows.hashchange();
  await page.click({}, "new-play");
  const gameId = page.game().id, oldDecision = page.game().pending.id;
  await page.click({ choice: page.game().pending.options.find((o) => o.card).id });
  await page.click({}, "submit-action");
  assert.match(page.notice(), /response_lost_fixture/);
  assert.equal(page.game().ledger.length, 1);
  await page.click({}, "refresh-play");
  assert.equal(page.game().id, gameId);
  assert.notEqual(page.game().pending.id, oldDecision);
  assert.equal(page.game().ledger.length, 1);
  assert.equal(page.requests.filter((r) => r.url === "/api/play").length, 1);
});

test("UI pauses a series after the in-flight game and prevents switching its run mid-request", async () => {
  let started, release;
  const pending = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const page = await ui({ local: true, seriesGate: { started, release: gate } });
  const running = page.click({}, "run");
  await pending;
  await page.change("run-select", "demo");
  await page.click({}, "pause-run");
  assert.match(page.html(), /Pausing after this game/);
  release();
  await running;
  assert.equal(page.requests.filter((r) => r.url.endsWith("/next")).length, 1);
  assert.match(page.html(), /Resume series/);
  assert.match(page.notice(), /Series paused/);
});

// Real handler, disk persistence and engine; the DOM is still a minimal harness.
// This intentionally makes no claim about browser layout, focus or HTTP sockets.
async function localTransport(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dominion-ui-handler-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const handler = await createHandler({ dataRoot: dir, gameFactory: (options) =>
    newGame({ ...options, seed: `ui-controls:${options.kingdom.join(",")}` }) });
  return async (url, options = {}) => {
    const req = Readable.from(options.body ? [Buffer.from(options.body)] : []);
    req.url = new URL(url, "http://127.0.0.1:8766/").pathname;
    req.method = options.method || "GET";
    req.headers = { host: "127.0.0.1:8766", ...Object.fromEntries(
      Object.entries(options.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
    ) };
    let status, headers, body;
    await handler(req, {
      writeHead(s, h) { status = s; headers = h; },
      end(value) { body = value; },
    });
    return new Response(body, { status, headers });
  };
}

test("UI keeps the saved seat after a transient reconnect failure and can retry without a new game", async (t) => {
  const transport = await localTransport(t);
  let page = await ui({ transport });
  await page.click({}, "new-play");
  const original = page.table(), saved = page.storage.get("dominion-play");
  for (const failureUrl of [`/api/play/${original.id}`, "/api/status"]) {
    let failOnce = true;
    page = await ui({ storage: page.storage, transport: async (url, options) => {
      if (url === failureUrl && failOnce) {
        failOnce = false;
        throw new Error("temporary_connection_failure");
      }
      return transport(url, options);
    } });
    page.context.location.hash = "#play"; page.windows.hashchange();
    assert.equal(page.storage.get("dominion-play"), saved);
    assert.match(page.html(), /Reconnect to saved game/);
    assert.doesNotMatch(page.html(), /id="new-play"/);
    await page.click({}, "refresh-play");
    assert.deepEqual(page.table(), original);
    assert.equal(page.requests.filter((r) => r.url === "/api/play").length, 0);
  }
  await page.click({}, "reset-play");
  assert.doesNotMatch(page.html(), /id="new-play" disabled/);
});

test("UI controls complete all ten kingdoms through the real handler, including attacks, reload and repeated actions", async (t) => {
  const transport = await localTransport(t);
  let page = await ui({ transport });
  const kinds = new Set();
  let multiSelect = false, decisions = 0;
  for (const [index, kingdom] of KINGDOMS.entries()) {
    page.context.location.hash = "#play"; page.windows.hashchange();
    await page.change("kingdom", kingdom.id);
    await page.click({}, "new-play");
    let table = page.table();
    assert.deepEqual(table.view.kingdom, kingdom.cards);
    const id = table.id, memory = new Memory();
    let steps = 0;
    while (!table.view.result && !table.stopped && steps++ < 1500) {
      const d = table.view.decision;
      assert.ok(d, `${kingdom.id}: human must have the next decision`);
      kinds.add(d.kind); decisions++;
      assert.ok(page.html().includes(`data-decision-id="${d.id}"`));
      assert.equal(table.view.players[1].hand, undefined);
      assert.doesNotMatch(JSON.stringify(table), /"(?:rng|seed|ledger|initial|requests)"\s*:/);
      if (table.view.currentPlayer !== 0) {
        assert.match(page.html(), /Respond to the attack/);
        assert.match(page.html(), /Opponent’s turn resources/);
      }
      if (d.kind === "treasure" && steps % 2 === 0) {
        await page.click({}, "all-treasures");
      } else {
        const answer = choose(table.view, table.events, memory, index % 2 ? "engine" : "money");
        multiSelect ||= answer.selection.length > 1;
        for (const choice of answer.selection) {
          assert.ok(page.html().includes(`data-choice="${choice}"`));
          await page.click({ choice });
        }
        assert.doesNotMatch(page.html(), /id="submit-action"[^>]*disabled/);
        await page.click({}, "submit-action");
      }
      assert.doesNotMatch(page.notice(), /failed/i);
      table = page.table();
      assert.equal(table.id, id);
      assert.ok(table.view.result || table.view.decision.id !== d.id, "accepted move advances the pending decision");
      if (steps === 1) {
        const last = page.requests.findLast((r) => r.url.endsWith("/act"));
        const duplicate = await transport(last.url, last.options);
        assert.equal(duplicate.status, 200);
        assert.deepEqual({ ...await duplicate.json(), token: table.token }, table);
        page = await ui({ transport, storage: page.storage });
        assert.deepEqual(page.table(), table);
        page.context.location.hash = "#play"; page.windows.hashchange();
      }
    }
    assert.equal(table.stopped, null, kingdom.id);
    assert.equal(table.view.result?.status, "completed", kingdom.id);
    assert.match(page.html(), /Final VP:/);
    assert.doesNotMatch(page.html(), /id="submit-action"/);
    await page.click({}, "reset-play");
    assert.equal(page.storage.get("dominion-play"), undefined);
    assert.match(page.html(), /Choose your kingdom/);
  }
  assert.ok(kinds.has("reaction"), "an attack must actually require a reaction");
  assert.ok(kinds.has("discard"), "Militia must actually require discards");
  assert.ok(multiSelect, "multi-card selection must actually be submitted");
  t.diagnostic(JSON.stringify({ games: KINGDOMS.length, completed: KINGDOMS.length, controlSteps: decisions, kinds: [...kinds], apiSpendUSD: 0 }));
});

test("Custom setup validates ten cards, plays against the selected bot, and restores the same seat", async (t) => {
  const transport = await localTransport(t);
  let page = await ui({ transport });
  page.context.location.hash = "#play"; page.windows.hashchange();
  await page.change("kingdom", "custom");
  await page.toggleCard("kingdom", "Cellar");
  assert.match(page.html(), /9 \/ 10 cards selected/);
  assert.match(page.html(), /id="new-play" disabled/);
  await page.click({}, "new-play");
  assert.equal(page.requests.filter((r) => r.url === "/api/play").length, 0);
  await page.toggleCard("kingdom", "Witch");
  await page.change("play-opponent", "money");
  await page.change("play-first", "1");
  await page.click({}, "new-play");
  const table = page.table();
  assert.deepEqual(table.view.kingdom, [...KINGDOMS[0].cards.filter((c) => c !== "Cellar"), "Witch"].sort());
  assert.equal(table.view.names[1], "Money + Smithy");
  assert.ok(table.events[0].text.includes("Money + Smithy plays first"));
  assert.match(page.html(), /<h2>Money \+ Smithy<\/h2>/);
  page = await ui({ transport, storage: page.storage });
  assert.deepEqual(page.table(), table);
  for (const input of [{ kingdom: "custom", cards: ["Village"] },
    { kingdom: "custom", cards: Array(10).fill("Village") },
    { kingdom: "first-game", cards: KINGDOMS[0].cards },
    { kingdom: "first-game", seed: "chosen" }, { kingdom: "first-game", first: true },
    { kingdom: "first-game", opponent: "live_model" }]) {
    const response = await transport("/api/play", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
    assert.equal(response.status, 400);
  }
});

test("Study builder exports executable public configuration without starting games or accepting invalid budgets", async () => {
  const page = await ui();
  page.context.location.hash = "#studies"; page.windows.hashchange();
  assert.match(page.html(), /10 games · \$0 API spend/);
  const requests = page.requests.length;
  await page.change("study-kingdom", "custom");
  await page.change("study-maxInputTokens", "16000");
  assert.match(page.html(), /id="download-study" disabled/);
  await page.click({}, "download-study");
  assert.equal(page.downloads.length, 0);
  await page.change("study-compactAtTokens", "8000");
  await page.change("study-maxMemoryBytes", "8192");
  await page.click({}, "download-study");
  assert.equal(page.downloads.length, 1);
  assert.equal(page.downloads[0].name, "dominion-study.json");
  const config = studyConfig(JSON.parse(await page.downloads[0].blob.text()));
  assert.equal(config.maxInputTokens, 16000); assert.equal(config.compactAtTokens, 8000);
  assert.equal(config.maxMemoryBytes, 8192);
  assert.deepEqual(config.kingdomCards, [...KINGDOMS[2].cards].sort());
  assert.equal(page.requests.length, requests, "configuring and downloading never calls the server");
  assert.doesNotMatch(JSON.stringify(config), /"(?:seed|rng|apiKey|paidExecution)"\s*:/);
});

test("Simulation and legacy study reports cannot display verified live-model labels", async () => {
  const page=await ui(); page.context.location.hash='#studies'; page.windows.hashchange();
  const fixture=studyFixture(); delete fixture.apiSpendUSD;
  Object.assign(fixture,{mode:'model_study',inferenceSource:'injected_http_fixture',costIsUpperBound:true,costUpperUSD:1.25,allowanceUSD:5,reservedUSD:0});
  const requests=page.requests.length;
  await page.openStudy(fixture);
  assert.match(page.html(),/Injected HTTP simulation/);
  assert.match(page.html(),/Simulated cost ceiling/);
  assert.doesNotMatch(page.html(),/Live model study/);
  delete fixture.inferenceSource; await page.openStudy(fixture);
  assert.match(page.html(),/Execution source unverified/);
  assert.doesNotMatch(page.html(),/Live model study/);
  assert.equal(page.requests.length,requests);
});

test("Live study reports show API costs, learner tokens and unfinished attempts without claiming mock play or running a call", async () => {
  const page=await ui(); page.context.location.hash='#studies'; page.windows.hashchange();
  const fixture=studyFixture(); delete fixture.apiSpendUSD;
  Object.assign(fixture,{mode:'model_study',inferenceSource:'remote_api',costIsUpperBound:true,costUpperUSD:1.25,allowanceUSD:5,reservedUSD:0.1,
    active:{id:fixture.schedule.schedule.at(-1).id,runtimeStatus:'paused'},error:'uncertain_provider_charge'});
  fixture.attempts[0].usageBySeat=[{inputTokens:123456,outputTokens:789},{inputTokens:1,outputTokens:2}];
  fixture.attempts[0].memoryReadsBySeat=[3,0];
  const requests=page.requests.length; await page.openStudy(fixture);
  assert.match(page.html(),/Live model study/); assert.match(page.html(),/Cost ceiling so far/);
  assert.match(page.html(),/\$1.25/); assert.match(page.html(),/\$5.00 total allowance/);
  assert.match(page.html(),/123456 \/ 789/); assert.match(page.html(),/uncertain_provider_charge/);
  assert.match(page.html(),/In progress · paused/);
  assert.doesNotMatch(page.html(),/Free fixed policies|mock estimates|mock label/);
  assert.equal(page.requests.length,requests);
  fixture.costUpperUSD=-1; await page.openStudy(fixture);
  assert.match(page.notice(),/Could not open study/);
});

test("Notebook study UI shows five pairs, missing outcomes and safe provenance without uploading or exposing notes", async () => {
  const page = await ui(); page.context.location.hash = '#studies'; page.windows.hashchange();
  const manifest = createNotebookSchedule({ ...studyConfig({ design: 'notebook_transfer' }), model: 'gpt-6.1-sol' });
  const attempts = manifest.schedule.slice(0, -1).map(row => ({ id: row.id, runtimeStatus: 'finished',
    result: { status: 'completed', winners: [row.learnerSeat], turns: [21, 20], scores: [42, 36] },
    memoryReadsBySeat: row.preparation === 'notebook_only' ? [3, 3] : [0, 0], parentUnchanged: true }));
  const report = { mode: 'mock_study', status: 'running', schedule: publicSchedule(manifest), attempts,
    analysis: analyzeStudy(manifest, attempts), apiSpendUSD: 0, disclaimer: 'Synthetic fixture; no model learning.',
    provenance: { notebook: { contentBytes: 123, fileCount: 1, contentDigest: 'content-hash',
      files: { 'secret.txt': 'PRIVATE_NOTE_CANARY' }, source: { game: 7, limitations: '<img src=x onerror=alert(1)>' } } } };
  const requests = page.requests.length; await page.openStudy(report);
  assert.match(page.html(), /Does the notebook help/);
  assert.equal((page.html().match(/data-study-pair=/g) || []).length, 5);
  assert.equal((page.html().match(/data-study-attempt=/g) || []).length, 10);
  assert.match(page.html(), /Fixed opponent/); assert.match(page.html(), /Notebook only/);
  assert.match(page.html(), /Not estimable/); assert.match(page.html(), /content-hash/);
  assert.match(page.html(), /3 read\/search calls/);
  assert.match(page.html(), /data-study-game="[^"]+" disabled/);
  assert.match(page.html(), /&lt;img/); assert.doesNotMatch(page.html(), /<img src=x|PRIVATE_NOTE_CANARY/);
  assert.equal(page.requests.length, requests);
  await page.click({ studyGame: attempts[0].id });
  assert.equal(page.requests.length, requests, 'Saved mode cannot request a local replay');

  report.provenance.studyId = '00000000-0000-4000-8000-000000000001';
  const localPage = await ui({ local: true, runtime: true, studyReplay: { studyId: report.provenance.studyId, attemptId: attempts[0].id } });
  localPage.context.location.hash = '#studies'; localPage.windows.hashchange();
  await localPage.openStudy(report);
  await localPage.click({ studyGame: attempts[0].id });
  assert.equal(localPage.context.location.hash, '#overview');
  assert.equal(localPage.requests.at(-1).url, `/api/runs/${report.provenance.studyId}`);
  assert.match(localPage.html(), /FREE API MOCK/);
  await localPage.click({ detailTab: 'memory' });
  assert.match(localPage.html(), /record.txt/);
});

test("Saved-run listing failure preserves the local play controls", async () => {
  const page = await ui({ local: true, failRunList: true });
  assert.match(page.notice(), /Saved runs could not be loaded/);
  page.context.location.hash = '#play'; page.windows.hashchange();
  assert.match(page.html(), /id="new-play"/);
  await page.click({}, 'new-play');
  assert.ok(page.table()?.id);
  assert.match(page.html(), /id="submit-action"/);
});
