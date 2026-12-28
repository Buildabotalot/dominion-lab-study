// One opening-notebook request using the same prompt builder and chat adapter as practice.
// The Actions report contains only configuration, counts, a finish reason and field presence.
import { readFile } from 'node:fs/promises';
import { notebookMessages } from '../src/notes-player.js';
import { chatClient } from '../src/tinker-chat.js';
import { rehearsalClient } from '../src/notes-rehearsal.js';
import { notesRehearsal } from './live-mode.js';

const rehearsal = notesRehearsal();
const protocol = JSON.parse(await readFile(new URL('../../research/hillclimb/protocol.json', import.meta.url), 'utf8'));
const config = protocol.practice;
if (config.model !== protocol.models.study || !config.model.endsWith(':free')) throw new Error('unexpected_diagnostic_model');
const client = rehearsal ? rehearsalClient() : chatClient({
  key: process.env.TINKER_API_KEY, baseUrl: config.api_base, model: config.model, extraBody: config.extra_body,
  maxAttempts: 1, fetchImpl: (url, init) => fetch(url, { ...init, redirect: 'error' }),
});
let finishReason, reasoningPopulated;
const visible = await client.complete(notebookMessages('', null, config.notebook_max_words),
  { temperature: config.practice_temperature, maxTokens: config.notebook_max_tokens },
  (reason, metadata) => { finishReason = reason; reasoningPopulated = metadata?.reasoning_content_populated ?? false; });

console.log(JSON.stringify({
  model: client.model,
  temperature: config.practice_temperature,
  reasoning_effort: config.extra_body.reasoning_effort,
  max_completion_tokens: config.notebook_max_tokens,
  requests: client.usage.requests,
  retries: client.usage.retries,
  prompt_tokens: Number.isSafeInteger(client.usage.prompt_tokens) ? client.usage.prompt_tokens : null,
  completion_tokens: Number.isSafeInteger(client.usage.completion_tokens) ? client.usage.completion_tokens : null,
  finish_reason: finishReason,
  visible_characters: Array.from(visible).length,
  visible_words: visible.match(/\S+/gu)?.length ?? 0,
  reasoning_content_populated: reasoningPopulated,
}, null, 2));
