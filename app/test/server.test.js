import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHandler } from "../src/server.js";
import { Readable } from "node:stream";
import { newGame } from "../src/engine.js";
import { KINGDOMS } from "../src/cards.js";
import { choose, Memory } from "../src/agents.js";

test("HTTP request handler and persistence (in-process, no listening socket)", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dominion-test-"));
  const handler = await createHandler({ getPort: () => 8766, dataRoot: dir });
  const base = "http://127.0.0.1:8766";
  // Exercise the real request handler with HTTP-like streams, without a network listener.
  const fetch = async (url, options = {}) => {
    const req = Readable.from(options.body ? [Buffer.from(options.body)] : []);
    const u = new URL(url);
    req.url = u.pathname + u.search;
    req.method = options.method || "GET";
    req.headers = {
      host: "127.0.0.1:8766",
      ...Object.fromEntries(
        Object.entries(options.headers || {}).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      ),
    };
    let status = 200,
      headers = {},
      data = "";
    const res = {
      writeHead(s, h) {
        status = s;
        headers = h;
      },
      end(chunk = "") {
        data += chunk;
      },
    };
    await handler(req, res);
    return new Response(data, { status, headers });
  };
  const get = (url) => fetch(base + url);
  const post = (url, body = {}, headers = {}) =>
    fetch(base + url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  try {
    await t.test(
      "Static routing serves the UI and refuses source, traversal, snapshots and seed paths",
      async () => {
        const page = await get("/");
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Dominion Lab/);
        for (const url of [
          "/app/src/random.js",
          "/src/engine.js",
          "/private/runtime",
          "/private/model-runtime",
          "/src/openai-provider.js",
          "/api/model",
          "/api/memory",
          "/.git/config",
          "/api/seed",
          "/%2e%2e/package.json",
        ])
          assert.equal((await get(url)).status, 404, url);
        assert.equal((await get("/app.js")).status, 200);
      },
    );
    await t.test(
      "Host, Origin, content-type, oversized payload and unknown-field requests are rejected",
      async () => {
        assert.equal(
          (await post("/api/runs", {}, { Origin: "https://evil.example" }))
            .status,
          403,
        );
        assert.equal(
          (
            await fetch(base + "/api/status", {
              headers: { Host: "evil.example" },
            })
          ).status,
          403,
        );
        assert.equal(
          (await fetch(base + "/api/runs", { method: "POST", body: "{}" }))
            .status,
          400,
        );
        assert.equal((await post("/api/runs", { seed: "guess" })).status, 400);
        assert.equal(
          (await post("/api/runs", { padding: "x".repeat(10000) })).status,
          400,
        );
        const status = await (await get("/api/status")).json();
        assert.equal(status.paidModelsEnabled, false);
      },
    );
    let run;
    await t.test(
      "Simultaneous next-game requests commit one game, and responses contain no private state",
      async () => {
        run = await (await post("/api/runs")).json();
        const responses = await Promise.all([
          post(`/api/runs/${run.id}/next`, { expectedGame: 0 }),
          post(`/api/runs/${run.id}/next`, { expectedGame: 0 }),
        ]);
        for (const response of responses) {
          assert.equal(response.status, 200);
          const data = await response.json();
          assert.equal(data.games.length, 1);
          const wire = JSON.stringify(data);
          for (const key of [
            "rng",
            "initial",
            "ledger",
            "requests",
            "key",
            "seed",
          ])
            assert.ok(!wire.includes(`"${key}"`));
        }
        const stored = JSON.parse(
          await readFile(path.join(dir, "runs", `${run.id}.json`)),
        );
        assert.equal(stored.games.length, 1);
      },
    );
    await t.test(
      "Restart journal reuses the original hidden shuffle instead of re-dealing",
      async () => {
        const initial = await newGame({
          kingdom: KINGDOMS[1].cards,
          first: 1,
          id: "persisted-initial",
          seed: "journal-test",
        });
        await writeFile(
          path.join(dir, "replays", `${run.id}-1.json`),
          JSON.stringify({ initial }),
        );
        const data = await (
          await post(`/api/runs/${run.id}/next`, { expectedGame: 1 })
        ).json();
        assert.equal(data.games[1].id, "persisted-initial");
      },
    );
    let human;
    await t.test(
      "Human seat token is required; no supplied seed or opponent hand reaches the player",
      async () => {
        assert.equal(
          (await post("/api/play", { kingdom: KINGDOMS[0].id, seed: "chosen" }))
            .status,
          400,
        );
        human = await (
          await post("/api/play", { kingdom: KINGDOMS[0].id })
        ).json();
        assert.ok(human.token);
        assert.equal((await get(`/api/play/${human.id}`)).status, 403);
        assert.equal(
          (
            await fetch(base + `/api/play/${human.id}`, {
              headers: { "X-Seat-Token": "wrong" },
            })
          ).status,
          403,
        );
        assert.equal(human.view.players[1].hand, undefined);
        const data = await (
          await fetch(base + `/api/play/${human.id}`, {
            headers: { "X-Seat-Token": human.token },
          })
        ).json();
        assert.equal(data.token, undefined);
      },
    );
    await t.test(
      "A full human-protocol game completes through the same validated HTTP actions",
      async () => {
        const token = human.token;
        let n = 0;
        while (!human.view.result && !human.stopped && n++ < 1000) {
          const move = choose(human.view, human.events, new Memory(), "money");
          const response = await post(
            `/api/play/${human.id}/act`,
            {
              decisionId: human.view.decision.id,
              requestId: `human_${n}`,
              selection: move.selection,
            },
            { "X-Seat-Token": token },
          );
          assert.equal(response.status, 200);
          human = await response.json();
          assert.equal(human.view.players[1].hand, undefined);
        }
        assert.equal(human.view.result?.status, "completed");
        assert.ok(n < 1000);
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
