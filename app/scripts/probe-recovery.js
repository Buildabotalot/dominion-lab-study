// A supplemental observation keeps the original trial and its score intact.
export function boundedTrials(originals) {
  return originals.flatMap(t => [4096, 8192].map((maxTokens, index) => {
      const body = {...t.body, max_tokens:maxTokens, reasoning:{effort:'low', exclude:true}};
      const reserve = Math.ceil((Buffer.byteLength(JSON.stringify(body)) + 4096) * t.m.inputCeiling + maxTokens * t.m.output);
      return {...t, baseId:t.id, id:t.id + '/recovery-' + (index + 1), body, reserve};
    }));
}

export function eligibleTrial(trial, done) {
  if (done[trial.id]) return false;
  if (!trial.baseId || trial.id.endsWith('/recovery-1')) return true;
  const previous = done[trial.baseId + '/recovery-1'];
  return previous?.invalid === true && previous.finishReason === 'length';
}
