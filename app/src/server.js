import http from "node:http";
import { readFile, writeFile, mkdir, rename, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { CARDS, KINGDOMS } from "./cards.js";
import {
  newGame,
  applyAction,
  observe,
  history,
  ActionError,
} from "./engine.js";
import { Memory, choose } from "./agents.js";
import { resolveKingdom } from "./kingdom-config.js";
import { createRun, nextGame, summary } from "./runner.js";

const project = fileURLToPath(new URL("../..", import.meta.url));
const webRoot = path.join(project, "app/web");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const json = (res, status, data) => {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(data));
};

export async function createHandler({
  getPort = () => 8766,
  dataRoot = path.join(project, "private/runtime"),
  gameFactory = newGame,
} = {}) {
  for (const dir of ["runs", "replays", "play"])
    await mkdir(path.join(dataRoot, dir), { recursive: true, mode: 0o700 });
  const locks = new Map();
  async function locked(key, fn) {
    const prior = locks.get(key) || Promise.resolve();
    const work = prior.catch(() => {}).then(fn);
    locks.set(key, work);
    try {
      return await work;
    } finally {
      if (locks.get(key) === work) locks.delete(key);
    }
  }
  const location = (kind, id) => path.join(dataRoot, kind, `${id}.json`);
  async function load(kind, id) {
    if (!UUID.test(id)) throw new ActionError("not_found");
    return JSON.parse(await readFile(location(kind, id), "utf8"));
  }
  async function save(kind, id, data) {
    const file = location(kind, id),
      temporary = `${file}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
    await rename(temporary, file);
  }
  async function body(req) {
    if (
      !String(req.headers["content-type"] || "").startsWith("application/json")
    )
      throw new ActionError("json_required");
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 8192)
        throw new ActionError("request_too_large");
    }
    try {
      const data = JSON.parse(raw || "{}");
      if (!data || Array.isArray(data) || typeof data !== "object") throw 0;
      return data;
    } catch {
      throw new ActionError("invalid_json");
    }
  }
  const exact = (value, keys) => {
    if (Object.keys(value).sort().join(",") !== [...keys].sort().join(","))
      throw new ActionError();
  };
  async function playBots(record) {
    let n = 0;
    while (
      !record.state.result &&
      record.state.pending.actor === 1 &&
      record.state.turn <= 160 &&
      n++ < 500
    ) {
      const view = observe(record.state, 1),
        memory = new Memory(record.memory);
      const move = choose(view, history(record.state, 1), memory, record.opponent || "engine");
      record.state = (
        await applyAction(record.state, 1, {
          decisionId: view.decision.id,
          requestId: `bot_${record.state.ledger.length}`,
          selection: move.selection,
        })
      ).state;
      record.memory = memory.snapshot();
    }
    if (!record.state.result && (record.state.turn > 160 || n >= 500))
      record.stopped = "turn_or_decision_limit";
  }
  const playView = (record) => ({
    id: record.id,
    view: observe(record.state, 0),
    events: history(record.state, 0),
    stopped: record.stopped || null,
  });
  return async (req, res) => {
    try {
      const expectedHost = `127.0.0.1:${getPort()}`,
        localhost = `localhost:${getPort()}`;
      if (![expectedHost, localhost].includes(req.headers.host))
        return json(res, 403, { error: "host_not_allowed" });
      if (
        req.headers.origin &&
        ![`http://${expectedHost}`, `http://${localhost}`].includes(
          req.headers.origin,
        )
      )
        return json(res, 403, { error: "origin_not_allowed" });
      if (req.headers["sec-fetch-site"] === "cross-site")
        return json(res, 403, { error: "cross_site_not_allowed" });
      const url = new URL(req.url, `http://${expectedHost}`),
        parts = url.pathname.split("/").filter(Boolean);
      if (req.method === "GET" && url.pathname === "/api/status")
        return json(res, 200, {
          local: true,
          paidModelsEnabled: false,
          costUSD: 0,
          kingdoms: KINGDOMS,
          cards: CARDS,
        });
      if (req.method === "GET" && url.pathname === "/api/runs") {
        const files = (await readdir(path.join(dataRoot, "runs"))).filter((f) =>
          f.endsWith(".json"),
        );
        const runs = await Promise.all(
          files.map((f) => load("runs", f.slice(0, -5))),
        );
        return json(
          res,
          200,
          runs
            .map(summary)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        );
      }
      if (req.method === "POST" && url.pathname === "/api/runs") {
        exact(await body(req), []);
        const run = await locked("new-run", async () => {
          if (
            (await readdir(path.join(dataRoot, "runs"))).filter((f) =>
              f.endsWith(".json"),
            ).length >= 20
          )
            throw new ActionError("run_limit_20");
          const r = createRun();
          await save("runs", r.id, r);
          return r;
        });
        return json(res, 201, run);
      }
      if (parts[0] === "api" && parts[1] === "runs" && parts[2]) {
        const id = parts[2];
        if (req.method === "GET" && parts.length === 3)
          return json(res, 200, await load("runs", id));
        if (
          req.method === "POST" &&
          parts[3] === "next" &&
          parts.length === 4
        ) {
          const input = await body(req);
          exact(input, ["expectedGame"]);
          if (
            !Number.isInteger(input.expectedGame) ||
            input.expectedGame < 0 ||
            input.expectedGame > 9
          )
            throw new ActionError();
          const run = await locked(`run:${id}`, async () => {
            const current = await load("runs", id);
            if (current.mode !== "scripted") throw new ActionError("use_runtime_cli");
            if (
              current.games.length !== input.expectedGame ||
              current.status !== "running"
            )
              return current;
            // Durable initial snapshot prevents a restart from obtaining a new shuffle.
            const journalId = `${id}-${input.expectedGame}`,
              journal = path.join(dataRoot, "replays", `${journalId}.json`);
            let record;
            try {
              record = JSON.parse(await readFile(journal, "utf8"));
            } catch (e) {
              if (e.code !== "ENOENT") throw e;
              record = {
                initial: await gameFactory({
                  kingdom: KINGDOMS[input.expectedGame].cards,
                  names: current.agents.map((a) => a.name),
                  first: input.expectedGame % 2,
                }),
              };
              await writeFile(journal, JSON.stringify(record), {
                mode: 0o600,
                flag: "wx",
              });
            }
            const advanced = await nextGame(current, {
              initialState: record.initial,
            });
            const temporary = `${journal}.tmp`;
            await writeFile(temporary, JSON.stringify(advanced.privateReplay), {
              mode: 0o600,
            });
            await rename(temporary, journal);
            await save("runs", id, advanced.run);
            return advanced.run;
          });
          return json(res, 200, run);
        }
      }
      if (req.method === "POST" && url.pathname === "/api/play") {
        const input = await body(req);
        if (!Object.hasOwn(input, "kingdom") || Object.keys(input).some((key) => !["kingdom", "cards", "opponent", "first"].includes(key))) throw new ActionError();
        const opponent = input.opponent === undefined ? "engine" : input.opponent;
        const first = input.first === undefined ? 0 : input.first;
        if (!["engine", "money"].includes(opponent) || ![0, 1].includes(first)) throw new ActionError();
        let kingdom;
        try { kingdom = resolveKingdom(input.kingdom, input.cards === undefined ? null : input.cards); }
        catch { throw new ActionError("invalid_kingdom_config"); }
        const id = crypto.randomUUID(),
          token = crypto.randomUUID();
        const record = {
          id,
          token,
          opponent,
          memory: {},
          state: await gameFactory({
            kingdom: kingdom.cards,
            names: ["You", opponent === "engine" ? "Engine Builder" : "Money + Smithy"],
            first,
          }),
        };
        await playBots(record);
        await save("play", id, record);
        return json(res, 201, { ...playView(record), token });
      }
      if (parts[0] === "api" && parts[1] === "play" && parts[2]) {
        const id = parts[2];
        const answer = await locked(`play:${id}`, async () => {
          const record = await load("play", id);
          if (req.headers["x-seat-token"] !== record.token)
            throw new ActionError("unauthorized");
          if (req.method === "GET" && parts.length === 3)
            return playView(record);
          if (
            req.method === "POST" &&
            parts.length === 4 &&
            parts[3] === "act"
          ) {
            if (record.stopped) throw new ActionError("game_stopped");
            record.state = (
              await applyAction(record.state, 0, await body(req))
            ).state;
            await playBots(record);
            await save("play", id, record);
            return playView(record);
          }
          throw new ActionError("not_found");
        });
        return json(res, 200, answer);
      }
      const assets = {
        "/": "index.html",
        "/app.js": "app.js",
        "/style.css": "style.css",
        "/demo.json": "demo.json",
        "/validation.json": "validation.json",
      };
      if (req.method === "GET" && Object.hasOwn(assets, url.pathname)) {
        const file = assets[url.pathname],
          types = {
            html: "text/html",
            js: "text/javascript",
            css: "text/css",
            json: "application/json",
          };
        const content = await readFile(path.join(webRoot, file));
        res.writeHead(200, {
          "Content-Type": `${types[file.split(".").at(-1)]}; charset=utf-8`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
        });
        return res.end(content);
      }
      return json(res, 404, { error: "not_found" });
    } catch (e) {
      const code =
        e instanceof ActionError
          ? e.code
          : e.code === "ENOENT"
            ? "not_found"
            : "internal_error";
      json(
        res,
        code === "unauthorized"
          ? 403
          : code === "not_found"
            ? 404
            : code === "internal_error"
              ? 500
              : 400,
        { error: code },
      );
    }
  };
}
export async function startServer({
  port = 8766,
  dataRoot = path.join(project, "private/runtime"),
  gameFactory = newGame,
} = {}) {
  let server;
  const handler = await createHandler({
    getPort: () => server.address().port,
    dataRoot,
    gameFactory,
  });
  server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const server = await startServer({
    port: Number(process.env.DOMINION_PORT || 8766),
  });
  console.log(`Dominion Lab: http://127.0.0.1:${server.address().port}`);
  console.log("Scripted bots only. Paid API execution is disabled.");
}
