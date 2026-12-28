const $ = (s) => document.querySelector(s);
const escape = (x) =>
  String(x ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
let run = null,
  local = false,
  running = false,
  selectedGame = null,
  detailTab = "decisions",
  step = 0,
  report = null,
  study = null,
  catalog = {},
  kingdoms = [],
  play = null,
  savedPlay = null,
  selected = [],
  busy = false,
  savedRuns = [],
  selectedKingdom = "first-game",
  customCards = [],
  selectedOpponent = "engine",
  selectedFirst = 0,
  replayPlayer = "all",
  replayKind = "all",
  pauseRequested = false;
const state = { tab: "overview" };
const studyDraft = { kingdomId: "witching-hour", kingdomCards: null, models: ["gpt-6.1-sol"],
  lineages: 1, learningGames: 2, maxInputTokens: 32000, compactAtTokens: 24000,
  maxMemoryBytes: 98304, maxSummaryBytes: 16384, maxOutputTokens: 2048, reflectionCalls: 4 };
const studyFields = [
  ["lineages", "Independent learners", 1, 100], ["learningGames", "Learning games per learner", 1, 100],
  ["maxInputTokens", "Context limit (input tokens)", 2000, 128000], ["compactAtTokens", "Request compaction at (tokens)", 1, 127999],
  ["maxOutputTokens", "Output limit per call (tokens)", 1, 16000], ["maxMemoryBytes", "Notebook capacity (bytes)", 1024, 98304],
  ["maxSummaryBytes", "Compaction summary limit (bytes)", 256, 16384], ["reflectionCalls", "Postgame calls per player", 1, 100],
];
const kingdomPool = () => Object.keys(catalog).filter((name) => !["Copper", "Silver", "Gold", "Estate", "Duchy", "Province", "Curse"].includes(name)).sort();
function kingdomPicker(prefix, id, cards) {
  return `<label class="field-label" for="${prefix}">Kingdom</label><select id="${prefix}" class="select">${kingdoms.map((k) => `<option value="${escape(k.id)}" ${k.id === id ? "selected" : ""}>${escape(k.name)}</option>`).join("")}<option value="custom" ${id === "custom" ? "selected" : ""}>Choose my own ten cards</option></select>` +
    (id === "custom" ? `<fieldset class="kingdom-picker"><legend>${cards.length} / 10 cards selected</legend><div class="kingdom-options">${kingdomPool().map((name) => `<label><input type="checkbox" data-kingdom-picker="${prefix}" value="${escape(name)}" ${cards.includes(name) ? "checked" : ""} ${cards.length >= 10 && !cards.includes(name) ? "disabled" : ""}>${escape(name)} <span class="muted">$${catalog[name].cost}</span></label>`).join("")}</div></fieldset>` : "");
}
function studyDraftError() {
  if (studyDraft.kingdomId === "custom" && studyDraft.kingdomCards?.length !== 10) return "Select exactly ten Kingdom cards.";
  if (studyFields.some(([key, , min, max]) => !Number.isSafeInteger(studyDraft[key]) || studyDraft[key] < min || studyDraft[key] > max)) return "Use whole numbers within the displayed limits.";
  if (studyDraft.compactAtTokens >= studyDraft.maxInputTokens) return "Compaction must start below the context limit; leave room for new observations.";
  if (studyDraft.lineages * studyDraft.models.length * (studyDraft.learningGames + 8) > 20000) return "Choose a study of at most 20,000 scheduled games.";
  return "";
}
function studySetup() {
  const error = studyDraftError(), games = studyDraft.lineages * studyDraft.models.length * (studyDraft.learningGames + 8);
  return `<details class="panel study-setup" open><summary>Configure a free memory study</summary><p class="small muted">Two-player games. Each learner keeps its own context and notebook across learning games. Fresh probes reset both; experienced probes copy the learning checkpoint without changing it.</p>${kingdomPicker("study-kingdom", studyDraft.kingdomId, studyDraft.kingdomCards || [])}<div class="config-grid"><label>Mock session label<select id="study-model" class="select"><option value="gpt-6.1-sol" ${studyDraft.models[0] === "gpt-6.1-sol" ? "selected" : ""}>Sol · free mock</option><option value="gpt-6-astra" ${studyDraft.models[0] === "gpt-6-astra" ? "selected" : ""}>Astra · free mock</option></select></label>${studyFields.map(([key, label, min, max]) => `<label for="study-${key}">${label}<input class="select" id="study-${key}" type="number" min="${min}" max="${max}" step="1" value="${escape(studyDraft[key])}"><span class="small muted">${min.toLocaleString()}–${max.toLocaleString()}</span></label>`).join("")}</div><p class="note">The agent writes its own summaries; there are no automatic strategic lessons. Smaller budgets can cause recorded failures. Opponents are sampled from the four scripted families; the JSON file supports choosing a subset.</p><p role="status">${error ? escape(error) : `<strong>${games} games · $0 API spend</strong> · ${studyDraft.learningGames} learning + 8 probes per learner`}</p><button class="button" id="download-study" ${error ? "disabled" : ""}>Download study configuration</button><p class="small">Save the file in your project, then run <code>npm run study:mock -- --config dominion-study.json --dry-run</code>. Remove <code>--dry-run</code> to execute. Downloading starts no games and makes no model calls.</p></details>`;
}
const apiRun = () => ["mock_api", "model_api"].includes(run?.mode);
const remoteRun = () => run?.mode === "model_api" && run?.inferenceSource === "remote_api";
async function api(url, body, headers = {}) {
  const response = await fetch(url, {
    ...(body !== undefined
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body),
        }
      : { headers }),
    cache: "no-store",
  });
  const value = await response.json();
  if (!response.ok)
    throw new Error(value.error || `Request failed (${response.status})`);
  return value;
}
function notice(message) {
  $("#notice").textContent = message;
  $("#notice").hidden = !message;
}
function stats(r) {
  let scores = [0, 0],
    wins = [0, 0],
    draws = 0,
    complete = 0;
  for (const g of r?.games || []) {
    if (g.result.status !== "completed") continue;
    complete++;
    if (g.result.winners.length === 2) {
      draws++;
      scores = scores.map((x) => x + 0.5);
    } else {
      scores[g.result.winners[0]]++;
      wins[g.result.winners[0]]++;
    }
  }
  return {
    scores,
    wins,
    draws,
    complete,
    decisions: (r?.games || []).reduce((n, g) => n + g.decisions, 0),
  };
}
function name(i) {
  return (selectedGame !== null ? run?.games[selectedGame]?.agents?.[i]?.name : null) || run?.agents[i]?.name || ["Engine Builder", "Money + Smithy"][i];
}
function card(name, count, selectId = null, order = null, showRules = false) {
  const c = catalog[name] || {};
  return `<button class="card ${showRules ? "with-rules" : ""} ${escape((c.type || "").toLowerCase())} ${selectId && selected.includes(selectId) ? "selected" : ""}" ${selectId ? `data-choice="${escape(selectId)}"` : `data-card="${escape(name)}"`} aria-label="${escape(name)}${count !== undefined ? `, ${count} remaining` : ""}" ${selectId ? `aria-pressed="${selected.includes(selectId)}"` : ""}><span class="card-top"><span class="card-cost">$${c.cost ?? "–"}</span>${count !== undefined ? `<span>${count} left</span>` : ""}</span><span class="card-name">${escape(name)}</span>${showRules ? `<span class="card-rules">${escape(c.text || "")}</span>` : ""}<span class="card-type">${escape(c.type || "Action")}${c.attack ? " · Attack" : ""}</span>${order ? `<span class="order">${order}</span>` : ""}</button>`;
}

function replayIndices(game) {
  const kinds = { attacks: ["reaction", "discard", "cellar"], trash: ["trash", "mine", "remodel"] };
  return game.trace.flatMap((t, i) =>
    (replayPlayer === "all" || t.actor === Number(replayPlayer)) &&
    (replayKind === "all" || (kinds[replayKind] || [replayKind]).includes(t.kind)) ? [i] : []);
}

function replayFilters(game) {
  const indices = replayIndices(game);
  return `<div class="replay-filters"><label>Player<select id="replay-player" class="select"><option value="all">Both players</option>${[0, 1].map((i) => `<option value="${i}" ${replayPlayer === String(i) ? "selected" : ""}>${escape(name(i))}</option>`).join("")}</select></label><label>Decision<select id="replay-kind" class="select">${[["all", "Every decision"], ["buy", "Purchases"], ["action", "Actions"], ["attacks", "Attacks and discards"], ["trash", "Trashing and upgrades"], ["gain", "Gains"], ["cleanup", "Cleanup"]].map(([value, label]) => `<option value="${value}" ${replayKind === value ? "selected" : ""}>${label}</option>`).join("")}</select></label><span class="muted small">${indices.length} matching decisions</span><button class="button secondary small-button" id="replay-reset">Show all</button></div>`;
}

function setupHelp() {
  return `<section class="panel local-setup"><div><div class="eyebrow">START THE LOCAL APP</div><h2>Play and run new games</h2><p>Run <code>npm start</code> in the project folder. Open the address shown in your terminal.</p></div><div class="setup-address"><span class="status-dot"></span>127.0.0.1:8766<p>Keep the Terminal window open while playing.</p></div></section>`;
}
function chart(
  series,
  labels,
  { max = 10, min = 0, caption = "Cumulative match points" } = {},
) {
  const w = 540,
    h = 205,
    left = 28,
    right = 14,
    top = 12,
    bottom = 30,
    n = Math.max(1, labels.length - 1),
    x = (i) => left + (i * (w - left - right)) / n,
    y = (v) =>
      h - bottom - ((v - min) * (h - top - bottom)) / Math.max(1, max - min);
  let svg = `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escape(caption)}">`;
  for (let i = 0; i <= 4; i++) {
    const val = min + ((max - min) * i) / 4;
    svg += `<line x1="${left}" x2="${w - right}" y1="${y(val)}" y2="${y(val)}"/><text x="0" y="${y(val) + 3}">${Number.isInteger(val) ? val : val.toFixed(1)}</text>`;
  }
  labels.forEach((label, i) => {
    if (labels.length <= 11 || i % Math.ceil(labels.length / 8) === 0)
      svg += `<text x="${x(i)}" y="${h - 8}" text-anchor="middle">${escape(label)}</text>`;
  });
  series.forEach((values, k) => {
    svg += `<polyline class="series-${k ? "b" : "a"}" fill="none" stroke-width="2.6" stroke-linejoin="round" points="${values.map((v, i) => `${x(i)},${y(v)}`).join(" ")}"/>`;
    values.forEach((v, i) => {
      if (values.length < 12 || i === values.length - 1)
        svg += `<circle cx="${x(i)}" cy="${y(v)}" r="3.4" fill="${k ? "#c77547" : "#366855"}" stroke="#fffefa" stroke-width="1.8"/>`;
    });
  });
  return svg + "</svg>";
}
function cumulative() {
  const a = [0],
    b = [0];
  for (const g of run?.games || []) {
    let aa = a.at(-1),
      bb = b.at(-1);
    if (g.result.status === "completed") {
      if (g.result.winners.length === 2) {
        aa += 0.5;
        bb += 0.5;
      } else if (g.result.winners[0] === 0) aa++;
      else bb++;
    }
    a.push(aa);
    b.push(bb);
  }
  return chart(
    [a, b],
    a.map((_, i) => i),
    { max: run?.scheduled || 10 },
  );
}
function winner(g) {
  return g.result.status !== "completed"
    ? '<span class="pill gray">' + escape(g.result.status) + "</span>"
    : g.result.winners.length === 2
      ? '<span class="pill gray">Draw</span>'
      : `<span class="pill ${g.result.winners[0] ? "orange" : ""}">${escape(name(g.result.winners[0]))}</span>`;
}
function header(
  title,
  description,
  actions = "",
  eyebrow = "THE STRATEGY LAB",
) {
  return `<div class="page-head"><div><div class="eyebrow">${eyebrow}</div><h1>${title}</h1><p>${description}</p></div><div class="actions">${actions}</div></div>`;
}
function overview() {
  const s = stats(run),
    games = run?.games || [];
  return (
    header(
      run?.scheduled && run.scheduled !== 10 ? `${run.scheduled} games. Every decision.` : "Ten games. Every decision.",
      "Play a bot, run free trials, and inspect how each deck developed.",
      `<button class="button secondary" id="export" ${!run ? "disabled" : ""}>↓ Export results</button><button class="button" id="run" ${running || !local ? "disabled" : ""}>${running ? "Running…" : run?.status === "running" && !apiRun() ? "▶ Resume series" : "+ Run 10 games"}</button>${running ? `<button class="button secondary" id="pause-run" ${pauseRequested ? "disabled" : ""}>${pauseRequested ? "Pausing after this game…" : "Pause after this game"}</button>` : ""}`,
      apiRun() ? "EXPERIMENTS / API PROTOCOL" : "EXPERIMENTS / SCRIPTED BASELINE",
    ) +
    `<div class="workspace-actions"><a class="play-entry" href="#play"><span class="play-entry-icon">♜</span><span><strong>${play && !play.view.result ? "Resume your game" : "Play against a bot"}</strong><span>Choose a kingdom and take a seat. Free scripted opponent.</span></span><span aria-hidden="true">→</span></a><div class="run-context"><span class="eyebrow">CURRENT RUN</span><strong>${run?.mode === "mock_api" ? "API mock rehearsal" : run?.mode === "model_api" ? (remoteRun() ? "Model feasibility run" : "API run · source unverified") : "Scripted baseline"}</strong><span class="small muted">${escape(run?.status || "Ready")} · ${games.length} games recorded</span></div></div>` +
    (!local
      ? '<div class="info-band">Saved results are ready to explore. To play or run new games, <a href="#play">start the local app</a>.</div>'
      : "") +
    (running
      ? `<div class="progress" aria-label="${games.length} of 10 games completed"><span style="width:${games.length * 10}%"></span></div>`
      : "") +
    `<div class="stats"><div class="stat"><div class="stat-label">Games completed <span>↗</span></div><div class="stat-value">${s.complete}<span class="muted"> / ${run?.scheduled || 10}</span></div><div class="stat-caption">${games.length - s.complete} unfinished · starts ${games.filter((g) => g.first === 0).length}/${games.filter((g) => g.first === 1).length}</div></div><div class="stat"><div class="stat-label">Match points</div><div class="stat-value">${s.scores[0]} <span class="muted">–</span> ${s.scores[1]}</div><div class="stat-caption">${escape(name(0))} · ${escape(name(1))}</div></div><div class="stat"><div class="stat-label">Decisions recorded</div><div class="stat-value">${s.decisions.toLocaleString()}</div><div class="stat-caption">Every choice has a replay entry</div></div><div class="stat"><div class="stat-label">API spend <span>○</span></div><div class="stat-value">$${Number(run?.costUSD || 0).toFixed(2)}</div><div class="stat-caption">${run?.costIsUpperBound ? "Conservative accounting ceiling; see provider bill" : "Paid model execution is disabled"}</div></div></div>
  <div class="panels"><section class="panel"><div class="panel-head"><div><h2>The series, game by game</h2><p>Cumulative match points · a draw adds ½ point each</p></div><span class="tag">${run?.scheduled || 10}-GAME PILOT</span></div>${cumulative()}<div class="legend"><span><i class="dot"></i>${escape(name(0))}</span><span><i class="dot orange"></i>${escape(name(1))}</span></div></section><section class="panel"><div class="panel-head"><h2>At the table</h2><span class="tag">${run?.mode === "model_api" ? (remoteRun() ? "MODEL SESSION" : "SOURCE UNVERIFIED") : run?.mode === "mock_api" ? "FREE API MOCK" : "FIXED POLICIES"}</span></div>${[0, 1].map((i) => `<div class="agent-row"><div class="avatar ${i ? "orange" : ""}">${i ? "$" : "♜"}</div><div><div class="agent-name">${escape(name(i))}</div><div class="agent-sub">${run?.mode === "model_api" ? (run.agents[i].kind === "mock" ? "Scripted opponent" : (remoteRun() ? "API model · private working memory" : "Execution source unverified")) : i ? "Treasure economy + one Smithy" : "Drawing, trashing, and attack priority"}</div></div><div class="agent-score">${s.scores[i]}</div></div>`).join("")}<div class="bar"><span style="width:${s.complete ? (s.scores[0] / s.complete) * 100 : 50}%"></span><span style="width:${s.complete ? (s.scores[1] / s.complete) * 100 : 50}%"></span></div><p class="note">${escape(apiRun() ? run.disclaimer : "These scripted bots use the same rules every game. This run checks the environment. It cannot measure model learning.")}</p></section></div>
  <div class="section-head"><h2>Game ledger <span class="muted">${games.length.toString().padStart(2, "0")} / ${run?.scheduled || 10}</span></h2><div class="actions">${savedRuns.length ? `<select class="select run-select" id="run-select" aria-label="Select experiment" ${running ? "disabled" : ""}><option value="demo" ${run?.id === demo?.id ? "selected" : ""}>Saved example series</option>${savedRuns.map((r) => `<option value="${escape(r.id)}" ${r.id === run?.id ? "selected" : ""}>${new Date(r.createdAt).toLocaleString()} · ${r.played}/${r.scheduled} · ${escape(r.mode)}</option>`).join("")}</select>` : ""}<span class="muted">Select a game to inspect it →</span></div></div>
  <div class="table-wrap"><table><thead><tr><th>Game</th><th>Kingdom</th><th>First player</th><th>Final VP</th><th>Turns</th><th>Outcome</th><th></th></tr></thead><tbody>${games.map((g, i) => `<tr data-game="${i}" tabindex="0" role="button" aria-label="Inspect game ${i + 1}: ${escape(g.kingdom.name)}"><td class="mono">${String(i + 1).padStart(2, "0")}</td><td><span class="kingdom-name">${escape(g.kingdom.name)}</span><span class="cell-sub">${escape(g.kingdom.theme)}</span></td><td>${escape(name(g.first))}</td><td>${g.result.scores ? g.result.scores.join(" / ") : "Unscored"}</td><td>${g.result.turns.join(" / ")}</td><td>${winner(g)}</td><td class="arrow">↗</td></tr>`).join("") || '<tr><td colspan="7" class="empty">Your first series is ready to run.</td></tr>'}</tbody></table></div>`
  );
}
function detail() {
  const g = run.games[selectedGame], indices = replayIndices(g);
  if (!indices.includes(step)) step = indices[0] ?? 0;
  const t = indices.length ? g.trace[step] : null, position = indices.indexOf(step);
  let out = `<div class="detail-head"><button class="back" id="back">← All games</button><div class="eyebrow">GAME ${String(selectedGame + 1).padStart(2, "0")} / ${escape(g.kingdom.id)}</div><div class="panel-head"><div><h1>${escape(g.kingdom.name)}</h1><p class="muted small">${escape(g.kingdom.theme)} · ${g.decisions} decisions · ${g.result.turns.join(" / ")} turns</p></div>${winner(g)}</div></div><div class="tabs">${[
    ["decisions", "Decision replay"],
    ["deck", "Decks & kingdom"],
    ["memory", "Memory record"],
  ]
    .map(
      ([id, label]) =>
        `<button class="tab-button ${detailTab === id ? "active" : ""}" data-detail-tab="${id}">${label}</button>`,
    )
    .join("")}</div>`;
  if (detailTab === "decisions") out += replayFilters(g);
  if (detailTab === "decisions" && !t) out += `<section class="panel empty"><h2>No matching decisions</h2><p>Try another player or decision type.</p><button class="button secondary" id="replay-reset">Show all decisions</button></section>`;
  if (detailTab === "decisions" && t) {
    const view = t.observation;
    const visible = g.perspectives[t.actor]
      .slice(0, t.eventRange[0])
      .slice(-20);
    out += `<div class="panel"><div class="panel-head"><div><h2>Step through the player’s information</h2><p>The hand and choices below are exactly what this bot received at this decision.</p></div><span class="review-label">RESEARCHER REPLAY</span></div><div class="trace-controls"><button class="button secondary small-button" id="prev" aria-label="Previous matching decision" ${position === 0 ? "disabled" : ""}>←</button><input id="step" aria-label="Replay decision" type="range" min="0" max="${indices.length - 1}" value="${position}"><button class="button secondary small-button" id="next" aria-label="Next matching decision" ${position >= indices.length - 1 ? "disabled" : ""}>→</button><span class="trace-number">${position + 1} / ${indices.length} · step ${step + 1}</span></div></div><div class="trace-layout" style="margin-top:20px"><section class="panel"><div class="eyebrow">TURN ${t.turn} · ${escape(name(t.actor))} · ${escape(t.kind)}</div><h2>${escape(t.prompt)}</h2><div class="chosen">${escape(t.choices.join(" + ") || "Decline / choose none")}</div><details class="legal-choices"><summary>All legal choices (${view.decision?.options.length ?? 0})</summary><p class="small">${(view.decision?.options || []).map((o) => escape(o.label)).join(" · ")}</p><p class="note">${t.macro ? "The agent selected the play-all-Treasures shortcut." : `Choose ${view.decision?.min ?? 1}–${view.decision?.max ?? 1}.`} Memory files read for this action: ${escape(t.memoryRead?.join(", ") || "none")}.</p></details><span class="tag">${t.annotationType === "scripted_rule" ? "SCRIPTED RULE EXPLANATION" : t.annotationType === "mock_provider" ? "FREE API MOCK · NOT MODEL REASONING" : t.annotationType === "model_action" && remoteRun() ? "MODEL ACTION RECORD" : "EXECUTION SOURCE UNVERIFIED"}</span><div class="quote">${escape(t.rationale)}</div>${t.annotationCaveat ? `<p class="note">${escape(t.annotationCaveat)}</p>` : ""}<div class="counters"><div class="counter"><strong>${view.actions}</strong><small>Actions</small></div><div class="counter"><strong>$${view.coins}</strong><small>Coins</small></div><div class="counter"><strong>${view.buys}</strong><small>Buys</small></div><div class="counter"><strong>${view.players[t.actor].deckCount}</strong><small>Cards in deck</small></div></div><h3>Hand at this decision</h3><div class="hand">${view.players[t.actor].hand.map((c) => card(c)).join("") || '<span class="muted small">Empty hand</span>'}</div><p class="note">No shuffle seed, RNG state, future draw order, or opponent hand is present. ${t.annotationType === "model_action" && remoteRun() ? "Actions and memory operations are evidence; explanations are not raw internal reasoning." : ["scripted_rule", "mock_provider"].includes(t.annotationType) ? "This annotation comes from a fixed policy, not a model’s thinking trace." : "Execution source is unverified; this is not established model-reasoning evidence."}</p></section><section class="panel"><h2>What this player had seen</h2><p class="muted small">Last 20 visible events before the decision</p><div class="event-list">${visible.map((e) => `<div class="event"><small>TURN ${e.turn} · ${escape(e.kind)}</small>${escape(e.text)}${e.cards ? `<div class="muted">Private cards: ${escape(e.cards.join(", "))}</div>` : ""}</div>`).join("") || '<div class="empty">No prior events</div>'}</div></section></div>`;
  } else if (detailTab === "deck") {
    const max = Math.max(10, ...g.timeline.flatMap((t) => t.scores)),
      min = Math.min(0, ...g.timeline.flatMap((t) => t.scores));
    out += `<section class="panel"><div class="panel-head"><div><h2>Victory points through the game</h2><p>Researcher-only reconstruction, unavailable to the bots during play.</p></div><span class="tag">END-OF-TURN SNAPSHOTS</span></div>${chart(
      [g.timeline.map((t) => t.scores[0]), g.timeline.map((t) => t.scores[1])],
      g.timeline.map((t) => t.turn),
      { max, min, caption: "Victory point history, researcher view" },
    )}<div class="legend"><span><i class="dot"></i>${escape(name(0))}</span><span><i class="dot orange"></i>${escape(name(1))}</span></div></section><div class="section-head"><h2>Final decks</h2><span class="muted">${escape(g.result.reason)}</span></div><div class="deck-grid">${[
      0, 1,
    ]
      .map(
        (i) =>
          `<section class="panel"><div class="panel-head"><h2>${escape(name(i))}</h2><span class="pill ${i ? "orange" : ""}">${g.result.scores?.[i] ?? "n/a"} VP</span></div>${
            Object.entries(g.result.decks?.[i] || {})
              .sort((a, b) => b[1] - a[1])
              .map(
                ([c, n]) =>
                  `<div class="deck-row"><span>${escape(c)}</span><strong>${n}</strong></div>`,
              )
              .join("") ||
            '<p class="muted small">Unfinished games have no final score.</p>'
          }</section>`,
      )
      .join(
        "",
      )}</div><div class="section-head"><h2>The kingdom</h2><span class="muted">Click a card for its rules</span></div><div class="supply-grid">${g.kingdom.cards.map((c) => card(c)).join("")}</div>`;
  } else if (detailTab === "memory")
    out += `<div class="info-band">${apiRun() ? "Each player has its own context and files. The records below show actual tool operations; reading a note does not prove it caused a decision." : "Each bot owns a separate memory store. These scripts save their own outcomes, but never revise their policy. Persistence is implemented; learning has not been demonstrated."}</div><div class="memory-files">${g.finalMemories
      .map(
        (files, i) =>
          `<section class="panel"><h2>${escape(name(i))}</h2>${Object.entries(
            files,
          )
            .map(
              ([file, text]) =>
                `<div class="eyebrow" style="margin-top:22px">${escape(file)}</div><pre>${escape(text)}</pre>`,
            )
            .join("")}</section>`,
      )
      .join("")}</div>`;
  if (detailTab === "memory" && g.memoryEvents?.length)
    out += `<section class="panel" style="margin-top:20px"><h2>Memory tools and compaction</h2>${g.memoryEvents.map((e) => `<details class="legal-choices"><summary>${escape(name(e.actor))} · ${escape(e.tool)} ${e.result?.error ? "· rejected" : ""}</summary><pre>${escape(JSON.stringify({ arguments: e.args, result: e.result, before: e.before, after: e.after }, null, 2))}</pre></details>`).join("")}</section>`;
  return out;
}
function validation() {
  return (
    header(
      "Trust is a test suite.",
      "What has been checked, what remains uncertain, and where the implementation can still fail.",
      "",
      "ENVIRONMENT / VALIDATION",
    ) +
    `<div class="stats"><div class="stat"><div class="stat-label">Tests passed</div><div class="stat-value">${report?.passed ?? "n/a"}</div><div class="stat-caption">${report ? escape(report.command) : "Validation report unavailable"}</div></div><div class="stat"><div class="stat-label">Tests failed</div><div class="stat-value">${report?.failed ?? "n/a"}</div><div class="stat-caption">Recorded test execution</div></div><div class="stat"><div class="stat-label">Kingdom cards</div><div class="stat-value">16</div><div class="stat-caption">Base second edition subset</div></div><div class="stat"><div class="stat-label">Muse compatibility game</div><div class="stat-value">${report?.museCompatibilityCompleted ? "Completed" : "n/a"}</div><div class="stat-caption">Recorded live OpenRouter result</div></div></div>
  <div class="warning"><strong>A tested prototype, not a certified benchmark.</strong><br>Scripted play and targeted fixtures provide evidence. They do not prove every Dominion rule interaction or every possible side channel is correct. This is not yet an independent security audit.</div>
  <div class="panels"><section class="panel"><h2>Recorded checks</h2><p class="muted small">${report ? `Run ${escape(new Date(report.generatedAt).toLocaleString())}` : "Run npm run verify locally to generate this report."}</p><ul class="check-list">${(report?.tests || []).map((t) => `<li><span class="check-mark">✓</span><span>${escape(t)}</span></li>`).join("")}</ul></section><section class="panel"><h2>Known limits</h2><ul class="check-list">${(report?.limitations || ["Only 16 kingdom cards are implemented.", "The local server is intended for one trusted researcher.", "Scripted agents are trusted code; arbitrary agent programs are not sandboxed."]).map((t) => `<li><span class="muted">↗</span><span>${escape(t)}</span></li>`).join("")}</ul><p class="note">Full source and the adversarial review are in the repository. Results export excludes private engine snapshots and randomness.</p></section></div>`
  );
}
function readStudy(value) {
  const rows = value?.schedule?.schedule, attempts = value?.attempts;
  const live = value?.mode === "model_study";
  const matched = value?.schedule?.design === "matched_win_series";
  const series = value?.schedule?.design === "win_series";
  const notebook = value?.schedule?.design === "notebook_transfer";
  if (value?.inferenceSource !== undefined &&
      (!(live ? ["remote_api","injected_http_fixture","unverified"] : ["scripted_mock"]).includes(value.inferenceSource)))
    throw new Error("Invalid execution provenance.");
  if (!["mock_study", "model_study"].includes(value?.mode) ||
      (live ? value.costIsUpperBound !== true || [value.costUpperUSD, value.allowanceUSD, value.reservedUSD].some((n) => !Number.isFinite(n) || n < 0) : value.apiSpendUSD !== 0) ||
      !Array.isArray(rows) || !rows.length || rows.length > 20000 || !Array.isArray(attempts) ||
      !Array.isArray(value.analysis?.primary) || !Array.isArray(value.analysis?.transfer) ||
      value.analysis.contrast !== (matched ? "memory_minus_reset_wins" : series ? "total_wins" : notebook ? "notebook_only_minus_fresh" : "live_experienced_minus_fresh") ||
      value.analysis.scheduled !== rows.length || value.analysis.recorded !== attempts.length ||
      value.analysis.missing !== rows.length - attempts.length)
    throw new Error("Choose a study report.json produced by npm run study:mock or study:live.");
  const ids = new Set();
  const rowKeys = ["id", "stage", "model", "lineage", "preparation", "condition", "pairId", "kingdomId", "learnerSeat", "first"];
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || ids.has(row.id) ||
        Object.keys(row).some((key) => !rowKeys.includes(key)) ||
        !(notebook ? ["probe"] : ["learning", "probe"]).includes(row.stage) || !(notebook ? ["fresh", "notebook_only"] : ["fresh", "live_experienced"]).includes(row.preparation) ||
        (notebook && row.condition !== "fixed_profile") ||
        typeof row.model !== "string" || typeof row.kingdomId !== "string" ||
        !Number.isSafeInteger(row.lineage) || row.lineage < 0 ||
        ![0, 1].includes(row.first) || ![0, 1].includes(row.learnerSeat)) throw new Error("Invalid or private study schedule; open report.json, not the journal or manifest.");
    ids.add(row.id);
  }
  const seen = new Set();
  for (const attempt of attempts) {
    if (!attempt || !ids.has(attempt.id) || seen.has(attempt.id)) throw new Error("Unknown or repeated study attempt.");
    if (attempt.result?.status === "completed") {
      const winners = attempt.result.winners;
      if (!Array.isArray(winners) || !winners.length || new Set(winners).size !== winners.length || winners.some((w) => ![0, 1].includes(w)))
        throw new Error("Invalid completed-game outcome.");
    }
    seen.add(attempt.id);
  }
  for (const summary of [...value.analysis.primary, ...value.analysis.transfer]) {
    if (!summary || typeof summary.model !== "string" ||
        !Number.isSafeInteger(summary.scheduledPairs) || summary.scheduledPairs < 0 ||
        !Number.isSafeInteger(summary.completedPairs) || summary.completedPairs < 0 || summary.completedPairs > summary.scheduledPairs ||
        !Array.isArray(summary.allScheduledBounds) || summary.allScheduledBounds.length !== 2 ||
        [summary.completePairMean, ...summary.allScheduledBounds].some((v) => v !== null && (!Number.isFinite(v) || v < -1 || v > 1)))
      throw new Error("Invalid study comparison summary.");
  }
  // Reports are unauthenticated local files. Verify the displayed arithmetic
  // against their attempt ledger so a stale or edited summary cannot mislead.
  const pairs = new Map(), records = new Map(attempts.map(a => [a.id, a]));
  const treatment = notebook ? "notebook_only" : "live_experienced";
  for (const row of rows.filter(r => matched || r.stage === "probe")) {
    if (typeof row.pairId !== "string" || !row.pairId ||
        !(matched || notebook ? ["fixed_profile"] : ["familiar_profile", "new_profile"]).includes(row.condition)) throw new Error("Invalid study pair.");
    if (!pairs.has(row.pairId)) pairs.set(row.pairId, []);
    const group = pairs.get(row.pairId), first = group[0];
    if (group.some(r => r.preparation === row.preparation) || first &&
        ["model", "lineage", "condition", "learnerSeat", "first", "kingdomId"].some(k => first[k] !== row[k])) throw new Error("Invalid study pair.");
    group.push(row);
  }
  const points = row => { const r = records.get(row.id)?.result; return r?.status !== "completed" ? null : r.winners.length === 2 ? (matched ? 0 : 0.5) : Number(r.winners.includes(row.learnerSeat)); };
  if (series && (rows.length !== 50 || rows.some(row => row.stage !== "learning" || row.preparation !== "live_experienced") ||
      value.analysis.wins !== rows.filter(row => points(row) === 1).length)) throw new Error("Invalid win series.");
  if (matched && (pairs.size !== 50 || rows.length !== 100)) throw new Error("Invalid matched win series.");
  const effects = [...pairs.values()].map(group => {
    if (group.length !== 2) throw new Error("Incomplete scheduled pair.");
    const a = points(group.find(r => r.preparation === treatment)), b = points(group.find(r => r.preparation === "fresh"));
    return { model: group[0].model, condition: group[0].condition, difference: a === null || b === null ? null : a - b,
      lower: (a ?? 0) - (b ?? 1), upper: (a ?? 1) - (b ?? 0) };
  });
  const models = [...new Set(effects.map(e => e.model))], equal = (a, b) => a === b || typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-12;
  for (const [key, condition] of [["primary", matched || notebook ? "fixed_profile" : "familiar_profile"], ["transfer", "new_profile"]]) {
    const summaries = value.analysis[key];
    if (summaries.length !== models.length || new Set(summaries.map(s => s.model)).size !== models.length) throw new Error("Study summary does not match attempts.");
    for (const model of models) {
      const s = summaries.find(s => s.model === model), all = effects.filter(e => e.model === model && e.condition === condition), complete = all.filter(e => e.difference !== null);
      const mean = (xs, k) => xs.length ? xs.reduce((n, e) => n + e[k], 0) / xs.length : null;
      if (!s || s.scheduledPairs !== all.length || s.completedPairs !== complete.length || !equal(s.completePairMean, mean(complete, "difference")) ||
          !equal(s.allScheduledBounds[0], mean(all, "lower")) || !equal(s.allScheduledBounds[1], mean(all, "upper"))) throw new Error("Study summary does not match attempts.");
    }
  }
  return value;
}
function studyPage() {
  const notebook = study?.schedule?.design === "notebook_transfer";
  const matched = study?.schedule?.design === "matched_win_series";
  const series = study?.schedule?.design === "win_series";
  let out = header(matched ? "Does experience improve win rate?" : series ? "50-game win series" : notebook ? "Does the notebook help?" : "Does experience transfer?", matched ? "One continuing player and one reset player face the same 50 deals." : series ? "Win as many of the 50 scheduled games as possible." : notebook ? "Fresh conversations in both conditions; only one receives the frozen notebook." : "Compare fresh and experienced checkpoints against familiar and newly sampled opponents.",
    study ? '<button class="button secondary" id="close-study">Close report</button>' : "", "EXPERIMENTS / MEMORY STUDIES");
  if (!study) out += studySetup();
  out += '<section class="panel study-upload"><label for="study-file"><strong>Open a study report</strong></label><p>Select the report.json written by <code>npm run study:mock</code> or <code>npm run study:live</code> inside its printed study folder.</p><input id="study-file" type="file" accept=".json,application/json"><p class="note">Read in this browser tab only; no upload or game execution. Reloading closes the report. Up to 5 MiB. Live runs require a separate local manifest and credentials; this page cannot enable paid calls.</p></section>';
  if (!study) return out;
  const rows = study.schedule.schedule, records = new Map(study.attempts.map((a) => [a.id, a]));
  const complete = study.attempts.filter((a) => a.result?.status === "completed").length;
  const live = study.mode === "model_study";
  const source = study.inferenceSource ?? (live ? "unverified" : "scripted_mock");
  const remote = live && source === "remote_api", simulated = source === "injected_http_fixture";
  const sourceLabel = remote ? "API" : simulated ? "simulated API" : live ? "unverified source" : "mock label";
  const number = (v) => Number.isFinite(v) ? escape(v) : "n/a";
  const effect = (v) => Number.isFinite(v) ? `${v > 0 ? "+" : ""}${(100 * v).toFixed(1)} pp` : "Not estimable";
  const preparation = p => p === "fresh" ? "Fresh" : p === "notebook_only" ? "Notebook only" : "Experienced";
  out += `<div class="warning"><strong>${remote ? "Live model study · scripted opponents" : simulated ? "Injected HTTP simulation · no real model calls or API spend" : live ? "Execution source unverified · not established live-model evidence" : "Free fixed policies. This test cannot measure learning."}</strong><br>${live ? "This is a feasibility study; differences alone do not establish learning. " : ""}This study has no public-data preparation arm. Imported summaries are descriptive, not independent validation; ${matched || series ? "the player faces one fixed opponent throughout the series." : notebook ? "the notebook is the only retained artifact and every probe starts independently." : "a new profile is sampled with replacement and may resemble the familiar one."}</div><div class="stats"><div class="stat"><div class="stat-label">Scheduled attempts</div><div class="stat-value">${rows.length}</div><div class="stat-caption">${rows.filter((r) => r.stage === "learning").length} learning · ${rows.filter((r) => r.stage === "probe").length} probes</div></div><div class="stat"><div class="stat-label">Completed games</div><div class="stat-value">${complete}</div><div class="stat-caption">Official completed outcomes only</div></div><div class="stat"><div class="stat-label">Failed or truncated</div><div class="stat-value">${study.attempts.length - complete}</div><div class="stat-caption">${rows.length - study.attempts.length} not yet recorded</div></div><div class="stat"><div class="stat-label">${simulated ? "Simulated cost ceiling" : live ? "Cost ceiling so far" : "API spend"}</div><div class="stat-value">${live ? `$${study.costUpperUSD.toFixed(2)}` : "$0"}</div><div class="stat-caption">${live ? `$${study.allowanceUSD.toFixed(2)} total allowance · $${study.reservedUSD.toFixed(2)} unresolved reservations` : "Mock protocol rehearsal"}</div></div></div><div class="panels">`;
  if (study.active) out += `</div><p class="note">Current game: ${escape(study.active.runtimeStatus)}${study.error ? ` · ${escape(study.error)}` : ""}. It remains unfinished; no replacement game or automatic retry.</p><div class="panels">`;
  if (series) out += `<section class="panel"><h2>Series score</h2><p><strong>${number(study.analysis.wins)} wins</strong> across ${complete} completed games of 50 scheduled.</p></section>`;
  for (const [title, summaries] of matched ? [["Memory advantage", study.analysis.primary]] : series ? [] : notebook ? [["Fixed opponent · notebook transfer", study.analysis.primary]] : [["Familiar opponent", study.analysis.primary], ["Newly sampled opponent", study.analysis.transfer]]) {
    out += `<section class="panel"><h2>${title}</h2><p>${matched ? "Difference in outright win rate within completed pairs." : (notebook ? "Notebook only" : "Experienced") + " minus fresh match points; draws count as ½."}</p>${summaries.map((s) => `<div class="agent-row study-effect"><div><strong>${escape(s.model)} · ${sourceLabel}</strong><p class="small muted">${number(s.completedPairs)} / ${number(s.scheduledPairs)} paired outcomes</p></div><strong>${effect(s.completePairMean)}</strong></div><p class="small">Missing-outcome bounds: ${effect(s.allScheduledBounds?.[0])} to ${effect(s.allScheduledBounds?.[1])}</p>`).join("") || '<p class="muted">No pairs scheduled.</p>'}<p class="note">Bounds cover missing outcomes, not statistical uncertainty. ${matched ? "" : "These are match-point differences, not pure win rates."}</p></section>`;
  }
  out += '</div>';
  if (study.provenance) {
    const p = study.provenance, fields = ["version", "design", "probePairs", "models", "lineages", "learningGames", "kingdomId", "kingdomCards", "opponentFamilies", "maxDecisions", "maxTurns", "maxCallsPerDecision", "maxInvalids", "reflectionCalls", "maxInputTokens", "compactAtTokens", "maxOutputTokens", "maxMemoryBytes", "maxSummaryBytes"];
    const configuration = Object.fromEntries(fields.filter((key) => Object.hasOwn(p.specification || {}, key)).map((key) => [key, p.specification[key]]));
    out += `<details class="panel"><summary>Study configuration and provenance</summary><p class="note">Recorded settings identify this rehearsal. The imported file is not independently authenticated.</p><pre>${escape(JSON.stringify({ studyId: p.studyId, createdAt: p.createdAt, sourceDigest: p.sourceDigest, configDigest: p.configDigest, executionDigest: p.executionDigest, inferenceSource: source, provider: study.provider, harness: study.harness, configuration }, null, 2))}</pre></details>`;
  }
  if (notebook) {
    const n = study.provenance?.notebook;
    out += `<section class="panel notebook-summary"><h2>Frozen notebook</h2><p>${number(n?.contentBytes)} bytes · ${number(n?.fileCount)} file(s) · source game ${number(n?.source?.game)}</p><p class="small muted">Content hash: ${escape(n?.contentDigest || "Unavailable")}</p><p class="note">${escape(n?.source?.limitations || "Source provenance unavailable.")} This tests one notebook artifact, not general learning ability. Each probe starts independently; its writes never update the source.</p></section>`;
    const cell = row => {
      const a = row && records.get(row.id), r = a?.result;
      const outcome = r?.status === "completed" ? (r.winners.length === 2 ? "Draw" : r.winners.includes(row.learnerSeat) ? "Win" : "Loss") : r?.status || "Not recorded";
      return row ? `${escape(outcome)} · ${number(r?.turns?.[row.learnerSeat])} turns · ${number(r?.scores?.[row.learnerSeat])} VP<br><small>${number(a?.memoryReadsBySeat?.[row.learnerSeat])} read/search calls · ${number(a?.memoryRetrievalsBySeat?.[row.learnerSeat])} returned text</small>${a ? `<button class="button secondary" data-study-game="${escape(row.id)}" ${local ? "" : "disabled"}>Replay and memory</button>` : ""}` : "Missing scheduled arm";
    };
    const pairs = [...new Set(rows.map(r => r.pairId))];
    out += '<section class="panel"><h2>Matched pairs</h2><p class="note">Same initial setup and opponent within each pair. Later draws can diverge as choices change. Replay buttons use the local researcher archive; start the local app to open them.</p><div class="table-wrap"><table><thead><tr><th>Pair</th><th>Learner starts?</th><th>Fresh</th><th>Notebook only</th><th>Match-point difference</th></tr></thead><tbody>';
    for (const [i, id] of pairs.entries()) {
      const pair = rows.filter(r => r.pairId === id), fresh = pair.find(r => r.preparation === "fresh"), experienced = pair.find(r => r.preparation === "notebook_only");
      const points = row => { const r = row && records.get(row.id)?.result; return r?.status !== "completed" ? null : r.winners.length === 2 ? 0.5 : Number(r.winners.includes(row.learnerSeat)); };
      const a = points(fresh), b = points(experienced);
      out += `<tr data-study-pair="${i}"><td>${i + 1}</td><td>${pair[0].learnerSeat === pair[0].first ? "Yes" : "No"}</td><td>${cell(fresh)}</td><td>${cell(experienced)}</td><td>${a === null || b === null ? "Not estimable" : effect(b - a)}</td></tr>`;
    }
    out += '</tbody></table></div></section>';
  }
  out += '<div class="section-head"><h2>Every scheduled attempt</h2><span class="muted">Missing outcomes remain visible</span></div><div class="table-wrap"><table><thead><tr><th>Game</th><th>Stage / opponent</th><th>Preparation</th><th>Learner / lineage</th><th>Seat</th><th>Outcome</th><th>Learner turns / VP</th><th>Learner input / output tokens</th><th>Calls / compactions / read-search / with text</th><th>Probe parent</th></tr></thead><tbody>';
  for (const [i, row] of rows.entries()) {
    const a = records.get(row.id), result = a?.result;
    let outcome = a ? result?.status || a.runtimeStatus || "Missing result" : study.active?.id === row.id ? `In progress · ${study.active.runtimeStatus}` : "Not recorded";
    if (result?.status === "completed") outcome = !Array.isArray(result.winners) || !result.winners.length ? "Invalid outcome" : result.winners.length === 2 ? "Draw" : result.winners.includes(row.learnerSeat) ? "Win" : "Loss";
    out += `<tr data-study-attempt="${i}"><td>${i + 1}</td><td>${row.stage === "learning" ? "Learning" : row.condition === "fixed_profile" ? "Probe · fixed opponent" : row.condition === "familiar_profile" ? "Probe · familiar" : "Probe · new profile"}</td><td>${preparation(row.preparation)}</td><td>${escape(row.model)}${remote ? "" : ` · ${sourceLabel}`}<span class="cell-sub">Lineage ${number(row.lineage)}</span></td><td>${row.learnerSeat + 1}</td><td>${escape(outcome)}</td><td>${number(result?.turns?.[row.learnerSeat])} / ${number(result?.scores?.[row.learnerSeat])}</td><td>${number(a?.usageBySeat?.[row.learnerSeat]?.inputTokens)} / ${number(a?.usageBySeat?.[row.learnerSeat]?.outputTokens)}${simulated ? " (simulated)" : live ? "" : " (mock estimates)"}</td><td>${number(a?.callsBySeat?.[row.learnerSeat])} / ${number(a?.compactionsBySeat?.[row.learnerSeat])} / ${number(a?.memoryReadsBySeat?.[row.learnerSeat])} / ${number(a?.memoryRetrievalsBySeat?.[row.learnerSeat])}</td><td>${row.stage !== "probe" ? "n/a" : a?.parentUnchanged === true ? "Unchanged" : a?.parentUnchanged === false ? "CHANGED" : "Not checked"}</td></tr>`;
  }
  return out + '</tbody></table></div>';
}
function architecture() {
  return (
    header(
      "A small, explicit boundary.",
      "One rules engine, one local server, and a dashboard. Game truth stays on the server.",
      "",
      "ENVIRONMENT / ARCHITECTURE",
    ) +
    `<section class="panel"><h2>From observation to action</h2><div class="flow"><div class="flow-box"><strong>Player</strong><br>Own hand, legal choices,<br>private working memory</div><div class="flow-arrow">→</div><div class="flow-box"><strong>Validated gateway</strong><br>Actor identity, choice limits,<br>atomic and repeat-safe actions</div><div class="flow-arrow">→</div><div class="flow-box"><strong>Trusted engine</strong><br>Rules, private randomness,<br>official game outcomes</div></div><div class="info-band">The shuffle implementation, seeds, RNG state, and resulting deck order are never included in player payloads or the browser bundle. Legal draws and reveals are visible.</div></section>
  <div class="deck-grid" style="margin-top:20px"><section class="panel"><h2>What persists</h2><p class="small muted">The game resets. Each agent’s private memory survives. The researcher retains decision logs, legal perspectives, and checkpoints after games 0, 5, and 10. Test branches must never write back into the original agent.</p><h2 style="margin-top:24px">What the first ten games mean</h2><p class="small muted">They demonstrate a working environment and reveal failures. These fixed policies do not learn. A ten-game result cannot establish model rankings or learning effects.</p></section><section class="panel source-list"><h2>Open-source references</h2><p><a href="https://github.com/dwarkeshsp/clocktower/tree/9fa9773bdcab793d972c6a42e614d3f8f32f12db" target="_blank" rel="noreferrer">Clocktower ↗</a><br>Player-specific event projections, one human/bot interface, inspectable replay.</p><p><a href="https://github.com/google-deepmind/open_spiel/tree/3c5361621d8b0fc05fc0456604d8fada7096a2cb" target="_blank" rel="noreferrer">OpenSpiel ↗</a><br>Separate state, observations, information states, and legal decisions.</p><p><a href="https://pettingzoo.farama.org/content/environment_tests/" target="_blank" rel="noreferrer">PettingZoo ↗</a><br>API compliance and deterministic seed testing.</p><p><a href="https://github.com/aronsar/domray/tree/1e1c857da3ba57cd85b49706d32205910c74a79f" target="_blank" rel="noreferrer">Dominion paper’s coauthor implementation ↗</a><br>Audited as a reference. Its visibility and validation defects are regression cases here.</p></section></div>`
  );
}
function playPage() {
  let out = header(
    "Your table.",
    "Build a deck, respond to attacks, and race for victory points.",
    play ? '<button class="button secondary" id="refresh-play">↻ Refresh table</button>' : "",
    "PLAY / FREE SCRIPTED OPPONENT",
  );
  if (!play && savedPlay)
    return out + `<section class="panel"><h2>Your saved game is waiting.</h2><p>We could not reload your table. Reconnect to the same game when the local server is available.</p><div class="actions"><button class="button" id="refresh-play" ${busy ? "disabled" : ""}>${busy ? "Reconnecting…" : "Reconnect to saved game"}</button><button class="button secondary" id="reset-play" ${busy ? "disabled" : ""}>Forget this saved seat</button></div><p class="small muted">Forgetting the seat removes your access to this game from this tab.</p></section>`;
  if (!play) {
    const kingdom = selectedKingdom === "custom" ? { name: "Custom kingdom", cards: customCards, theme: "Select exactly ten supported Kingdom cards." } : kingdoms.find((k) => k.id === selectedKingdom) || kingdoms[0];
    out += `<div class="game-setup"><section class="panel"><div class="eyebrow">01 / CHOOSE THE CARDS</div><h2>Choose your kingdom</h2><p class="muted small">Every game starts with 7 Coppers and 3 Estates. The ten kingdom piles change how you build your deck.</p>${kingdomPicker("kingdom", selectedKingdom, customCards)}<div class="config-grid"><label>Opponent<select id="play-opponent" class="select"><option value="engine" ${selectedOpponent === "engine" ? "selected" : ""}>Engine Builder</option><option value="money" ${selectedOpponent === "money" ? "selected" : ""}>Money + Smithy</option></select></label><label>First player<select id="play-first" class="select"><option value="0" ${selectedFirst === 0 ? "selected" : ""}>You</option><option value="1" ${selectedFirst === 1 ? "selected" : ""}>Bot</option></select></label></div><p class="kingdom-description">${escape(kingdom?.theme || "Choose a kingdom to preview its cards.")}</p><button class="button start-game" id="new-play" ${busy || !local || (selectedKingdom === "custom" && customCards.length !== 10) ? "disabled" : ""}>${busy ? "Dealing…" : "Start game →"}</button><p class="small muted">${selectedFirst === 0 ? "You" : "Bot"} go${selectedFirst === 0 ? "" : "es"} first · Free scripted opponent · $0 API spend</p>${!local ? '<p class="small">Start the local app below to take a seat.</p>' : ""}</section><section class="panel quick-rules"><div class="eyebrow">02 / TAKE YOUR TURN</div><h2>A quick reminder</h2><ol><li><strong>Action.</strong> Play an Action card. Some give you more Actions or cards.</li><li><strong>Treasure.</strong> Play Coppers, Silvers and Golds for money.</li><li><strong>Buy.</strong> Spend money on cards. Your purchases usually go to your discard pile.</li><li><strong>Cleanup.</strong> Discard your hand and played cards, then draw five.</li></ol><p class="note">Most victory points wins. The game ends after the turn that empties Provinces or any three supply piles. Equal points favor fewer turns.</p></section></div><div class="section-head"><h2>${escape(kingdom?.name || "Kingdom preview")}</h2><span class="muted">Click any card to read its rules</span></div><div class="supply-grid kingdom-preview">${(kingdom?.cards || []).map((c) => card(c, undefined, null, null, true)).join("")}</div>`;
    if (!local) out += setupHelp();
    return out;
  }
  const v = play.view, d = v.decision;
  const defending = d && v.currentPlayer !== 0;
  const activePhase = ["reaction", "discard"].includes(d?.kind) ? "defend" : v.phase;
  out += `<div class="table-status"><div><span class="eyebrow">TURN ${v.turn}</span><strong>${v.result ? "Game complete" : defending ? "Respond to the attack" : "Your turn"}</strong></div><ol class="turn-phases" aria-label="Turn phases">${["action", "treasure", "buy", "cleanup"].map((phase, i) => `<li ${activePhase === phase ? 'aria-current="step" class="current"' : ""}><span>${i + 1}</span>${phase[0].toUpperCase() + phase.slice(1)}</li>`).join("")}</ol></div>`;
  if (v.result)
    out += `<div class="success-head"><h2>${v.result.winners.length === 2 ? "A shared victory." : v.result.winners.includes(0) ? "You win." : `${escape(v.names[1])} wins.`}</h2><p class="small">Final VP: ${v.result.scores.join(" / ")} · Turns: ${v.result.turns.join(" / ")} · ${escape(v.result.reason)}</p><button class="button secondary" id="reset-play">Choose another kingdom</button></div>`;
  if (play.stopped)
    out += '<div class="warning">The game reached its turn or decision limit. It has no official winner.</div><button class="button secondary" id="reset-play">Choose another kingdom</button>';
  const chosen = (d?.options || []).filter((o) => selected.includes(o.id));
  out += `<div class="play-layout"><section class="panel decision-panel ${defending ? "defending" : ""}"><div class="panel-head"><div><div class="eyebrow">${defending ? "DEFENSE REQUIRED" : "MAKE YOUR MOVE"}</div><h2>${d ? escape(d.prompt) : "Game complete"}</h2></div><span class="tag">${escape(d?.kind || v.phase).toUpperCase()}</span></div><p class="small muted">${defending ? "Opponent’s turn resources" : "Your turn resources"}</p><div class="counters"><div class="counter"><strong>${v.actions}</strong><small>Actions</small></div><div class="counter"><strong>$${v.coins}</strong><small>Coins</small></div><div class="counter"><strong>${v.buys}</strong><small>Buys</small></div><div class="counter"><strong>${v.players[0].deckCount}</strong><small>Your draw pile</small></div></div>`;
  if (d && !play.stopped) {
    out += `<div class="choice-list" data-decision-id="${escape(d.id)}">${d.options.map((o) => o.card ? card(o.card, d.kind === "buy" || d.kind === "gain" ? v.supply[o.card] : undefined, o.id, selected.includes(o.id) ? selected.indexOf(o.id) + 1 : null, true) : `<button class="choice ${selected.includes(o.id) ? "selected" : ""}" data-choice="${escape(o.id)}" aria-pressed="${selected.includes(o.id)}">${escape(o.label)}</button>`).join("")}</div><div class="move-controls"><div class="selection-summary"><strong>${selected.length ? escape(selected.map((id) => d.options.find((o) => o.id === id)?.label || "").join(" → ")) : "Nothing selected"}</strong><span>${d.min === d.max ? `Choose ${d.min}` : `Choose ${d.min}–${d.max}`}${d.max > 1 ? " · selection order is preserved" : ""}</span></div><div class="actions"><button id="submit-action" class="button" ${busy || selected.length < d.min || selected.length > d.max ? "disabled" : ""}>${busy ? "Resolving…" : chosen.length === 1 ? `Confirm ${escape(chosen[0].label)} →` : selected.length ? `Confirm ${selected.length} cards →` : d.min === 0 ? "Choose none →" : "Select a choice"}</button>${d.kind === "treasure" ? `<button class="button secondary" id="all-treasures" ${busy ? "disabled" : ""}>Play all Treasures</button>` : ""}${selected.length ? '<button class="button secondary small-button" id="clear-selection">Clear</button>' : ""}</div></div>`;
  }
  out += `<h3 class="hand-heading">Your hand <span class="muted">${v.players[0].hand.length} cards</span></h3><div class="hand">${v.players[0].hand.map((c) => card(c)).join("") || '<span class="muted small">Empty hand</span>'}</div></section><aside class="table-side"><section class="panel opponent-panel"><div class="eyebrow">ACROSS THE TABLE</div><h2>${escape(v.names[1])}</h2><div class="opponent-hand" aria-label="${v.players[1].handCount} hidden cards">${Array.from({ length: Math.min(10, v.players[1].handCount) }, () => '<span aria-hidden="true">♜</span>').join("")}</div><p class="small">${v.players[1].handCount} cards in hand · ${v.players[1].turns} turns taken</p><dl class="opponent-facts"><dt>Discard top</dt><dd>${escape(v.players[1].discardTop || "Empty")}</dd><dt>In play</dt><dd>${escape(v.players[1].inPlay.join(", ") || "None")}</dd></dl></section><section class="panel"><h2>Game log</h2><div class="event-list">${play.events.slice(-30).reverse().map((e) => `<div class="event"><small>TURN ${e.turn}</small>${escape(e.text)}${e.cards ? `<div class="muted">Your cards: ${escape(e.cards.join(", "))}</div>` : ""}</div>`).join("")}</div></section></aside></div><div class="play-supply"><div class="section-head"><h2>Kingdom supply</h2><span class="muted">Remaining cards · click for rules</span></div><div class="supply-grid">${v.kingdom.map((c) => card(c, v.supply[c], null, null, true)).join("")}</div><div class="section-head"><h2>Treasure, victory and Curses</h2></div><div class="supply-grid basic-supply">${Object.keys(v.supply).filter((c) => !v.kingdom.includes(c)).map((c) => card(c, v.supply[c])).join("")}</div></div>`;
  return out;
}

function render() {
  state.tab = location.hash.slice(1) || "overview";
  if (!["overview", "studies", "play", "validation", "architecture"].includes(state.tab))
    state.tab = "overview";
  document
    .querySelectorAll("[data-tab]")
    .forEach((a) => a.classList.toggle("active", a.dataset.tab === state.tab));
  $("#page-name").textContent = {
    overview: "Experiments",
    studies: "Memory studies",
    play: "Play a game",
    validation: "Validation",
    architecture: "Architecture",
  }[state.tab];
  $("#mode").textContent = local ? "LOCAL · RESEARCHER VIEW" : "SAVED EXPERIMENT";
  $("#content").innerHTML =
    state.tab === "overview"
      ? selectedGame !== null && run?.games[selectedGame]
        ? detail()
        : overview()
      : state.tab === "studies"
        ? studyPage()
      : state.tab === "play"
        ? playPage()
        : state.tab === "validation"
          ? validation()
          : architecture();
}
async function runSeries() {
  if (!local || running) return;
  running = true;
  pauseRequested = false;
  notice("");
  try {
    if (!run || apiRun() || run.status !== "running") run = await api("/api/runs", {});
    selectedGame = null;
    render();
    while (run.status === "running" && run.games.length < 10 && !pauseRequested) {
      run = await api(`/api/runs/${run.id}/next`, {
        expectedGame: run.games.length,
      });
      render();
    }
    savedRuns = await api("/api/runs");
    if (pauseRequested && run.status === "running") notice("Series paused. Resume series will continue from the next saved game.");
    if (run.status === "failed")
      notice(
        "The series stopped on an engine error. The attempt remains in the ledger.",
      );
  } catch (e) {
    notice(`Run paused: ${e.message}. Resume uses the saved game state.`);
  } finally {
    running = false;
    render();
  }
}
function exportRun() {
  if (!run) return;
  downloadJSON(run, `dominion-${run.id}.json`);
}
function downloadJSON(value, filename) {
  const blob = new Blob([JSON.stringify(value, null, 2)], {
      type: "application/json",
    }),
    a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function persistPlay() {
  if (play) {
    savedPlay = { id: play.id, token: play.token };
    sessionStorage.setItem(
      "dominion-play",
      JSON.stringify(savedPlay),
    );
  }
}
async function act(selection) {
  const token = play.token;
  play = {
    ...(await api(
      `/api/play/${play.id}/act`,
      {
        decisionId: play.view.decision.id,
        requestId: crypto.randomUUID(),
        selection,
      },
      { "X-Seat-Token": token },
    )),
    token,
  };
  selected = [];
  persistPlay();
}
document.addEventListener("click", async (event) => {
  const target = event.target.closest("button,[data-game]");
  if (!target || busy) return;
  try {
    if (target.dataset.card) {
      const c = catalog[target.dataset.card] || {};
      $("#card-detail").innerHTML =
        `<div class="eyebrow">${escape(c.type || "Card")} · $${c.cost ?? "n/a"}</div><h2>${escape(target.dataset.card)}</h2><p>${escape(c.text || "")}</p>`;
      $("#card-dialog").showModal();
      return;
    }
    if (target.classList.contains("dialog-close")) {
      $("#card-dialog").close();
      return;
    }
    if (target.dataset.game !== undefined) {
      selectedGame = Number(target.dataset.game);
      step = 0;
      replayPlayer = replayKind = "all";
      detailTab = "decisions";
      render();
      window.scrollTo({ top: 0 });
      return;
    }
    if (target.dataset.studyGame !== undefined) {
      if (!local || running || !study?.attempts.some(a => a.id === target.dataset.studyGame)) return;
      const id = study.provenance?.studyId;
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid study archive identifier.");
      const archive = await api(`/api/runs/${encodeURIComponent(id)}`);
      const index = archive.games?.findIndex(g => g.studyAttempt?.id === target.dataset.studyGame);
      if (!(index >= 0)) throw new Error("Replay not found; export or resume this study with the current CLI.");
      run = archive; selectedGame = index; step = 0; detailTab = "decisions"; replayPlayer = replayKind = "all";
      location.hash = "#overview"; render(); return;
    }
    if (target.dataset.detailTab) {
      detailTab = target.dataset.detailTab;
      render();
      return;
    }
    if (target.dataset.choice) {
      if (busy) return;
      const id = target.dataset.choice,
        d = play.view.decision;
      if (selected.includes(id)) selected = selected.filter((x) => x !== id);
      else if (d.max === 1) selected = [id];
      else if (selected.length < d.max) selected.push(id);
      render();
      $(`[data-choice="${id}"]`)?.focus();
      return;
    }
    if (target.id === "pause-run") { pauseRequested = true; render(); return; }
    if (target.id === "close-study") { study = null; notice(""); render(); return; }
    if (target.id === "download-study") {
      const error = studyDraftError();
      if (error) throw new Error(error);
      downloadJSON(studyDraft, "dominion-study.json");
      notice("Configuration downloaded. No games started; run the CLI preview before execution.");
      return;
    }
    if (target.id === "replay-reset") { replayPlayer = replayKind = "all"; step = 0; render(); return; }
    if (target.id === "clear-selection") { selected = []; render(); return; }
    if (target.id === "run") return runSeries();
    if (target.id === "export") return exportRun();
    if (target.id === "back") {
      selectedGame = null;
      render();
      return;
    }
    if (target.id === "prev" || target.id === "next") {
      const indices = replayIndices(run.games[selectedGame]), position = indices.indexOf(step);
      step = indices[Math.max(0, Math.min(indices.length - 1, position + (target.id === "prev" ? -1 : 1)))] ?? 0;
      render();
      return;
    }
    if (target.id === "reset-play") {
      play = null;
      savedPlay = null;
      selected = [];
      sessionStorage.removeItem("dominion-play");
      render();
      return;
    }
    if (target.id === "refresh-play") {
      busy = true; render();
      const { id, token } = play || savedPlay;
      play = { ...(await api(`/api/play/${id}`, undefined, { "X-Seat-Token": token })), token };
      local = true;
      selected = [];
      notice("Table refreshed from your saved game.");
    }
    if (target.id === "new-play") {
      const kingdom = selectedKingdom;
      if (kingdom === "custom" && customCards.length !== 10) throw new Error("Choose exactly ten Kingdom cards.");
      busy = true;
      render();
      play = await api("/api/play", { kingdom, ...(kingdom === "custom" ? { cards: [...customCards] } : {}), opponent: selectedOpponent, first: selectedFirst });
      selected = [];
      persistPlay();
      notice("");
    }
    if (target.id === "submit-action") {
      busy = true;
      const chosen = [...selected];
      render();
      await act(chosen);
    }
    if (target.id === "all-treasures") {
      busy = true;
      render();
      while (play.view.decision?.kind === "treasure") {
        const o = play.view.decision.options.find((o) => o.card);
        if (!o) break;
        await act([o.id]);
      }
    }
  } catch (e) {
    notice(
      `Action request failed: ${e.message}. Refresh to reload the saved table; no replacement shuffle was requested.`,
    );
  } finally {
    if (busy) {
      busy = false;
      render();
    }
  }
});
document.addEventListener("keydown", (e) => {
  if (e.target.matches("[data-game]") && (e.key === "Enter" || e.key === " ")) {
    e.preventDefault();
    e.target.click();
  }
});
document.addEventListener("change", (e) => {
  const id = e.target.id, value = e.target.value, picker = e.target.dataset?.kingdomPicker;
  if (picker === "kingdom" || picker === "study-kingdom") {
    if (busy || !kingdomPool().includes(value)) return;
    let cards = picker === "kingdom" ? customCards : studyDraft.kingdomCards || [];
    cards = cards.includes(value) ? cards.filter((c) => c !== value) : cards.length < 10 ? [...cards, value].sort() : cards;
    if (picker === "kingdom") customCards = cards; else studyDraft.kingdomCards = cards;
    render(); $(`[data-kingdom-picker="${picker}"][value="${value}"]`)?.focus();
  }
  if (id === "kingdom" || id === "study-kingdom") {
    if (busy || (!kingdoms.some((k) => k.id === value) && value !== "custom")) return;
    if (id === "kingdom") {
      if (value === "custom" && !customCards.length) customCards = [...(kingdoms.find((k) => k.id === selectedKingdom)?.cards || [])];
      selectedKingdom = value;
    } else {
      studyDraft.kingdomCards = value === "custom" ? [...(kingdoms.find((k) => k.id === studyDraft.kingdomId)?.cards || studyDraft.kingdomCards || [])] : null;
      studyDraft.kingdomId = value;
    }
    render(); $(`#${id}`)?.focus();
  }
  if (id === "play-opponent" && ["engine", "money"].includes(value)) { selectedOpponent = value; render(); $("#play-opponent")?.focus(); }
  if (id === "play-first" && ["0", "1"].includes(value)) { selectedFirst = Number(value); render(); $("#play-first")?.focus(); }
  if (id === "study-model" && ["gpt-6.1-sol", "gpt-6-astra"].includes(value)) { studyDraft.models = [value]; render(); $("#study-model")?.focus(); }
  const field = studyFields.find(([key]) => id === `study-${key}`);
  if (field) {
    studyDraft[field[0]] = Number(value);
    render(); $(`#${id}`)?.focus();
  }
  if (e.target.id === "replay-player" || e.target.id === "replay-kind") {
    if (e.target.id === "replay-player") replayPlayer = e.target.value;
    else replayKind = e.target.value;
    step = 0; render(); $(`#${e.target.id}`)?.focus();
  }
  if (e.target.id === "step") {
    step = replayIndices(run.games[selectedGame])[Number(e.target.value)] ?? 0;
    render();
    $("#step")?.focus();
  }
});
document.addEventListener("change", async (e) => {
  if (e.target.id === "study-file") {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("The study report exceeds 5 MiB.");
      study = readStudy(JSON.parse(await file.text()));
      notice("Study report opened locally. No data was uploaded.");
    } catch (error) { notice(`Could not open study: ${error.message}`); }
    render();
  }
  if (e.target.id === "run-select") {
    if (running) return;
    try {
      run =
        e.target.value === "demo"
          ? demo
          : await api(`/api/runs/${e.target.value}`);
      selectedGame = null;
      render();
    } catch (err) {
      notice(err.message);
    }
  }
});
window.addEventListener("hashchange", () => {
  notice("");
  render();
});
let demo = null;
async function init() {
  try {
    const status = await api("/api/status");
    local = status.local;
    catalog = status.cards;
    kingdoms = status.kingdoms;
  } catch {
    local = false;
  }
  if (local) {
    try { savedRuns = await api("/api/runs"); }
    catch { notice("Saved runs could not be loaded. Local play and your saved seat are still available."); }
  }
  try {
    const bundle = window.__DOMINION_EMBED?.demo || (await api("demo.json"));
    demo = bundle.run;
    run = demo;
    catalog = Object.keys(catalog).length ? catalog : bundle.cards;
    kingdoms = kingdoms.length ? kingdoms : bundle.kingdoms;
  } catch {
    notice("No saved series is available. Start a local run.");
  }
  try {
    report =
      window.__DOMINION_EMBED?.validation || (await api("validation.json"));
  } catch {
    report = null;
  }
  if (local && savedRuns.length) {
    try {
      run = await api(`/api/runs/${savedRuns[0].id}`);
    } catch {}
  }
  // The seat survives temporary network/server errors, including a failed status
  // check. Only an unreadable saved record or an explicit reset discards it.
  try {
    const saved = JSON.parse(sessionStorage.getItem("dominion-play") || "null");
    if (saved) {
      if (typeof saved.id !== "string" || typeof saved.token !== "string" || !saved.id || !saved.token)
        throw new Error("invalid_saved_seat");
      savedPlay = { id: saved.id, token: saved.token };
    }
  } catch {
    sessionStorage.removeItem("dominion-play");
  }
  if (savedPlay && local) {
    try {
      play = {
        ...(await api(`/api/play/${savedPlay.id}`, undefined, {
          "X-Seat-Token": savedPlay.token,
        })),
        token: savedPlay.token,
      };
    } catch {
      notice("Your saved seat is intact. Open Play and reconnect to reload the same game.");
    }
  }
  render();
}
init();
