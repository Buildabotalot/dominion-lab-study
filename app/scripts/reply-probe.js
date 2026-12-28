#!/usr/bin/env node
// Historical live diagnostic. It answers one question: how many tokens does
// the free model need before it gives a visible answer, at each thinking level? Every request gets a large allowance,
// so the count that comes back is what the reply really used. Nothing is scored, and no reply text is printed or saved.
// The result sets reasoning_effort, decision_max_tokens and notebook_max_tokens in research/hillclimb/protocol.json.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { notebookMessages, recapGame, parseChoice } from '../src/notes-player.js';
import { playGame, MODEL_SEAT } from '../src/notes-study.js';
import { rehearsalClient } from '../src/notes-rehearsal.js';
import { notesRehearsal } from './live-mode.js';

const rehearsal = notesRehearsal();
const protocol = JSON.parse(await readFile(new URL('../../research/hillclimb/protocol.json', import.meta.url), 'utf8'));
const config = protocol.practice, key = process.env.TINKER_API_KEY;
if (config.model !== protocol.models.study || !config.model.endsWith(':free')) throw new Error('paid_model_refused');
if (!rehearsal && !key) throw new Error('missing_tinker_key');
const ALLOWANCE = 6000, EFFORTS = ['none', 'minimal', 'low'], PARALLEL = 3;

// Real prompts, taken from one scripted game on the practice kingdom. Its deal comes from a public label, not the study secret.
const scripted = rehearsalClient(), decisions = [];
const { review } = await playGame({ id: 'probe', block: 'probe', panel: 'probe', kingdom: protocol.fixed_kingdom,
  seed: createHash('sha256').update('reply-probe-public-deal').digest('hex'), opponent: 'paper_big_money', model_first: true },
  { complete: (messages, settings, onFinish) => { decisions.push(messages); return scripted.complete(messages, settings, onFinish); },
    temperature: 0, maxTokens: 1 });
const scriptedNotebook = await scripted.complete(notebookMessages('', null, config.notebook_max_words), {});
const prompts = {
  opening_notebook: [notebookMessages('', null, config.notebook_max_words), config.practice_temperature],
  rewrite_notebook: [notebookMessages(scriptedNotebook, recapGame(review, MODEL_SEAT), config.notebook_max_words), config.practice_temperature],
  early_decision: [decisions[0], config.test_temperature],
  late_decision: [decisions[decisions.length - 3], config.test_temperature],
};

const words = (text) => text.match(/\S+/gu)?.length ?? 0;
const optionCount = (messages) => [...messages[1].content.split('Options:\n')[1].matchAll(/^\d+\. /gm)].length;
const validChoice = (messages, visible) => parseChoice(visible, { options: Array(optionCount(messages)).fill({ id: 'listed' }) }) !== null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One request. Returns measurements only. Failures become fixed labels, so the key and the reply never reach the log. */
async function ask(prompt, effort, extra = {}) {
  const [messages, temperature] = prompts[prompt], started = Date.now(), row = { prompt, reasoning_effort: effort, ...extra };
  if (rehearsal) {
    const visible = await scripted.complete(messages, { temperature });
    row.visible_words = words(visible);
    if (prompt.endsWith('decision')) row.valid_choice = validChoice(messages, visible);
    return row;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetch(`${config.api_base}/chat/completions`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(300000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ ...extra, model: config.model, messages, temperature, max_completion_tokens: ALLOWANCE, reasoning_effort: effort }) });
    } catch (error) { row.failure = error?.name === 'TimeoutError' ? 'timeout' : 'unreachable'; continue; }
    row.http_status = response.status;
    if ([408, 409, 425, 429, 500, 502, 503, 504].includes(response.status)) { row.failure = 'busy'; row.retries = attempt + 1; await sleep(20000); continue; }
    delete row.failure;
    if (!response.ok) break;
    const data = await response.json().catch(() => null), message = data?.choices?.[0]?.message, content = message?.content;
    const visible = typeof content === 'string' ? content : '';
    const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content : '';
    Object.assign(row, { finish_reason: data?.choices?.[0]?.finish_reason ?? null,
      content_type: content === null ? 'null' : Array.isArray(content) ? 'array' : typeof content,
      prompt_tokens: data?.usage?.prompt_tokens ?? null, completion_tokens: data?.usage?.completion_tokens ?? null,
      visible_words: words(visible), reasoning_words: words(reasoning) });
    if (prompt.endsWith('decision')) row.valid_choice = validChoice(messages, visible);
    break;
  }
  row.seconds = Math.round((Date.now() - started) / 100) / 10;
  return row;
}

const jobs = EFFORTS.flatMap((effort) => Object.keys(prompts).map((prompt) => [prompt, effort]));
jobs.push(['early_decision', 'none'], ['late_decision', 'none']); // a second sample, to see how much the count varies
jobs.push(['early_decision', 'none', { separate_reasoning: false }]); // the undocumented switch that returns thinking inside the answer
const rows = Array(jobs.length);
let next = 0;
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  while (next < jobs.length) { const index = next++; rows[index] = await ask(...jobs[index]); }
}));
console.log(JSON.stringify({ model: rehearsal ? scripted.model : config.model, max_completion_tokens: ALLOWANCE, requests: rows.length, decisions_in_probe_game: decisions.length }));
for (const row of rows) console.log(JSON.stringify(row));
