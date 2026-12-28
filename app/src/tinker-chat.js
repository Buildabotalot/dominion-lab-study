// Minimal client for Tinker's OpenAI-compatible chat endpoint. Free-tier model IDs only, with one exception:
// a caller may name a paid model if it also gives `paid`, the model's prices and a dollar cap the client will not pass.
// The key is read from the environment by the caller and never appears in an error or a log line.

const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export function chatClient({ key, baseUrl, model, extraBody = {}, paid = null, fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), maxAttempts = 7, timeoutMs = 180000 }) {
  const free = typeof model === 'string' && model.endsWith(':free');
  // paid: { capUsd, prefill, sample, spentUsd }. Prices are dollars per million tokens. spentUsd is what earlier runs already spent.
  const capped = Boolean(paid) && paid.capUsd > 0 && paid.prefill > 0 && paid.sample > 0;
  if (typeof model !== 'string' || (!free && !capped)) throw new Error('paid_model_refused');
  if (typeof key !== 'string' || !key) throw new Error('missing_tinker_key');
  if (typeof baseUrl !== 'string' || !baseUrl.startsWith('https://')) throw new Error('invalid_base_url');
  const usage = { requests: 0, retries: 0, prompt_tokens: 0, completion_tokens: 0 };
  const cost = (promptTokens, completionTokens) => (free ? 0 : (promptTokens * paid.prefill + completionTokens * paid.sample) / 1e6);
  const spentUsd = () => (free ? 0 : (paid.spentUsd ?? 0) + cost(usage.prompt_tokens, usage.completion_tokens));
  let reserved = 0;

  /** Return only the visible answer. Provider errors use fixed labels safe for the job log. */
  async function complete(messages, { temperature, maxTokens }, onFinish) {
    const body = JSON.stringify({ ...extraBody, model, messages, temperature, max_completion_tokens: maxTokens });
    // Before sending, set aside the most this request can cost, so requests in flight cannot pass the cap together.
    // Half a token per character is more than any prompt uses.
    const most = cost(Math.ceil(body.length / 2), maxTokens);
    if (!free && spentUsd() + reserved + most > paid.capUsd) throw new Error('paid_cap_reached');
    reserved += most;
    try { return await send(body, onFinish); } finally { reserved -= most; }
  }

  async function send(body, onFinish) {
    let last = 'provider_unreachable';
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt) { usage.retries++; await sleep(Math.min(60000, 1000 * 2 ** attempt)); }
      let response;
      try {
        response = await fetchImpl(`${baseUrl}/chat/completions`, { method: 'POST', body,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(timeoutMs) });
      } catch { last = 'provider_unreachable'; continue; }
      if (RETRY_STATUS.has(response.status)) { last = `provider_${response.status}`; continue; }
      if (!response.ok) throw new Error(`provider_${response.status}`);
      let data;
      try { data = await response.json(); } catch {
        const mediaType = response.headers?.get('content-type')?.split(';')[0].trim();
        last = mediaType === 'text/html' ? 'provider_bad_response_html' : 'provider_bad_response_non_json';
        continue;
      }
      const choice = data?.choices?.[0], content = choice?.message?.content;
      let text = content;
      if (Array.isArray(content) && content.every((p) => p?.type === 'text' && typeof p.text === 'string')) {
        text = content.map((p) => p.text).join('');
      } else if (content === null && ['stop', 'length', 'tool_calls'].includes(choice.finish_reason)) {
        text = ''; // A completed generation with no visible answer goes through normal reply validation.
      }
      if (typeof text !== 'string') {
        last = choice ? 'provider_bad_response_message' : 'provider_bad_response_no_choice';
        continue;
      }
      usage.requests++;
      usage.prompt_tokens += data.usage?.prompt_tokens ?? 0;
      usage.completion_tokens += data.usage?.completion_tokens ?? 0;
      const finish = choice.finish_reason;
      onFinish?.(finish === 'stop' || finish === 'length' ? finish : finish == null ? 'unknown' : 'other',
        { reasoning_content_populated: typeof choice.message.reasoning_content === 'string' && /\S/u.test(choice.message.reasoning_content) });
      return text;
    }
    throw new Error(last);
  }
  return { complete, usage, model, spentUsd };
}
