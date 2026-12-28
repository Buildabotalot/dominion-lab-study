import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('The scripted guide plays both starting orders against each practice bot from the project root', () => {
  const output = execFileSync(process.execPath, ['research/hillclimb/guide_by_script.mjs', '2'],
    { cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 15000 });
  const lines = output.trim().split('\n');
  const mean = lines.pop();
  const scores = Object.fromEntries(lines.map(line => line.split(': ')));
  assert.deepEqual(Object.keys(scores).sort(), ['paper_big_militia', 'paper_big_money', 'paper_big_smithy']);
  const values = Object.values(scores).map(Number);
  for (const score of values) assert.ok([0, 0.25, 0.5, 0.75, 1].includes(score));
  assert.equal(mean, 'Mean: ' + (values.reduce((a, b) => a + b) / 3).toFixed(3) + ' over 6 games');
});
