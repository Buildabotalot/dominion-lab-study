// Isolated, scripted Notes rehearsal. Each invocation owns a fresh schedule.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.join('private', 'notes-study');
await mkdir(root, { recursive: true, mode: 0o700 });
const dir = await mkdtemp(path.join(root, 'smoke-'));
const schedule = path.join(dir, 'schedule.json');
const out = path.join(dir, 'run');
const env = { ...process.env, NOTES_STUDY_REHEARSAL: '1' };
delete env.TINKER_API_KEY;
execFileSync('python3', ['research/hillclimb/notes_schedule.py', '--out', schedule], {
  env: { ...env, HILLCLIMB_ROOT_SECRET: randomBytes(32).toString('hex') },
});
execFileSync(process.execPath, ['app/scripts/notes-study.js', 'smoke', '--schedule', schedule, '--out', out],
  { env, stdio: 'inherit' });
const file = path.join(out, 'smoke.json');
const report = JSON.parse(await readFile(file, 'utf8'));
const { practice, tests } = report.games_played;
console.log(`${report.model} played ${practice} practice games and ${tests} tests. Report saved to ${file}`);
if (report.model !== 'scripted-rehearsal' || report.status !== 'ok' || practice !== 2 || tests !== 6)
  throw new Error('Unexpected rehearsal results');
