// A scripted stand-in for the model, for free end-to-end rehearsals of the notes study.
// It reads only the prompt text, so a rehearsal exercises the same prompts, parsing and scoring as a live run.
export function rehearsalClient() {
  let notes = 0;
  const usage = { requests: 0, retries: 0, prompt_tokens: 0, completion_tokens: 0 };
  async function complete(messages, settings, onFinish) {
    usage.requests++;
    onFinish?.('stop');
    const text = messages[1].content;
    if (text.includes('Reply with the notebook text only.')) return `Rehearsal notebook ${notes++}: Province, then Gold, then Silver.`;
    const options = [...text.split('Options:\n')[1].matchAll(/^(\d+)\. (.+?)(?: \(cost \d+\))?$/gm)].map((m) => [Number(m[1]), m[2]]);
    const pick = ['Province', 'Gold', 'Silver'].map((want) => options.find(([, name]) => name === want)).find(Boolean)
      ?? options.find(([, name]) => name.startsWith('End')) ?? options[0];
    return `Reason: scripted rehearsal.\nChoice: ${pick[0]}`;
  }
  return { complete, usage, model: 'scripted-rehearsal' };
}
