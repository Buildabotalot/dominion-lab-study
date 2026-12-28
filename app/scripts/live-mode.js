// Only an explicit CLI flag can authorize provider access. Never forward it as a path or stage.
const argv = process.argv.slice(2);
export const args = argv.filter(arg => arg !== '--live');

export function requireLive(offline) {
  if (!argv.includes('--live')) {
    console.error('Use --live for provider access or ' + offline + ' to run offline.');
    process.exit(1);
  }
}

export function notesRehearsal() {
  if (process.env.NOTES_STUDY_REHEARSAL === '1') return true;
  requireLive('set NOTES_STUDY_REHEARSAL=1');
  return false;
}
