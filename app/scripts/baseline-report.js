import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const mean = xs => xs.length ? xs.reduce((a,b) => a+b,0)/xs.length : null;
export function policySummary(games, id) {
  const scheduled = games.filter(g => g.bots.includes(id));
  const done = scheduled.filter(g => g.result.status === 'completed');
  const points = done.map(g => g.result.winners.length === 2 ? 0.5 : Number(g.result.winners.includes(g.bots.indexOf(id))));
  const total = points.reduce((a,b) => a+b,0);
  return { id, completed: done.length, scheduled: scheduled.length,
    seedPairs: new Set(scheduled.map(g => g.pairId)).size,
    wins: points.filter(x => x === 1).length, draws: points.filter(x => x === 0.5).length,
    losses: points.filter(x => x === 0).length, matchPoints: mean(points),
    missingOutcomeBounds: scheduled.length ? [total/scheduled.length,(total+scheduled.length-done.length)/scheduled.length] : null,
    meanPlayerTurns: mean(done.map(g => g.result.turns.reduce((a,b) => a+b,0))) };
}

export function renderBaselineReport(report) {
  const ids = [...new Set(report.games.flatMap(g => g.bots))];
  const name = id => report.policySpecs.find(p => p.id === id)?.name || id;
  const esc = s => String(s).replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const table = (headers,rows) => `<table><thead><tr>${headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${esc(c ?? 'missing')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  const scoreTable = games => table(['Policy','Wins','Draws','Losses','Points/game','Completed / scheduled','Seed pairs','Mean total player turns'],ids.map(id => {
    const s = policySummary(games,id);
    return [name(id),s.wins,s.draws,s.losses,s.matchPoints?.toFixed(3),`${s.completed} / ${s.scheduled}`,s.seedPairs,s.meanPlayerTurns?.toFixed(1)];
  }));
  const kingdoms = report.kingdoms.map(k => {
    const games = report.games.filter(g => g.kingdomId === k.id);
    const matrix = table(['Row policy vs column →',...ids.map(name)],ids.map(id => [name(id),...ids.map(other => {
      if (id === other) return 'n/a';
      const s = policySummary(games.filter(g => g.bots.includes(other)),id);
      return `${s.matchPoints?.toFixed(3) ?? 'missing'} (${s.completed}/${s.scheduled})`;
    })]));
    return `<h2>${esc(k.name)}</h2><p>${esc(k.cards.join(', '))}</p>${scoreTable(games)}<details><summary>Matchups: points per game (completed/scheduled)</summary>${matrix}</details>`;
  }).join('');
  const states = report.fixedStates.map(s => {
    const baseline = s.rows.find(r => s.information.observation.decision.options.find(o => o.id === r.candidate)?.action === 'end');
    return `<p>${esc(s.inference)}</p><p>Turn ${esc(s.information.observation.turn)}, ${esc(s.information.observation.coins)} coins. Same future stream per replicate across candidates.</p>${table(['Candidate','Completed / scheduled','Points/game','Paired difference vs ending buys','Complete pairs','Missing-outcome bounds'],s.rows.map(r => {
      const differences = s.outcomes.filter(o => o.candidate === r.candidate).flatMap(o => {
        const b = s.outcomes.find(x => x.candidate === baseline?.candidate && x.replicate === o.replicate);
        return b?.matchPoints != null && o.matchPoints != null ? [o.matchPoints-b.matchPoints] : [];
      });
      return [r.label,`${r.completed} / ${r.scheduled}`,r.meanMatchPoints?.toFixed(3),mean(differences)?.toFixed(3),differences.length,r.missingOutcomeBounds.map(v => v.toFixed(3)).join('–')];
    }))}`;
  }).join('');
  const completed = report.games.filter(g => g.result.status === 'completed').length;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dominion baseline evaluation</title><style>body{font:16px/1.5 system-ui;max-width:1200px;margin:40px auto;padding:0 20px;background:#f6f3ec;color:#1e2825}table{border-collapse:collapse;background:white;display:block;overflow:auto;margin:20px 0}th,td{padding:10px 14px;border-bottom:1px solid #ddd;text-align:left}small{color:#50615c}code{overflow-wrap:anywhere}summary{cursor:pointer}</style><h1>Dominion baseline evaluation</h1><p>${esc(report.caveat)}</p><p>${completed}/${report.scheduled} completed games; ${report.fixedStates.reduce((n,s) => n+s.outcomes.length,0)} fixed-state continuations; $${esc(report.apiSpendUSD)} API spend.</p><p>Wins score 1; draws 0.5; losses 0. Each private deal is played with seats reversed. The two games in a pair are dependent. These are descriptive pilot results, with no significance tests or claim of a general ranking. Incomplete games stay listed and are excluded from completed-game means.</p><h2>Whole panel</h2><p>Equal weighting of these kingdoms and opponents.</p>${scoreTable(report.games)}${kingdoms}<h2>Fixed-state comparison</h2>${states}<p>Missing-outcome bounds account for unfinished games; they are not confidence intervals. The candidate set and state were selected by a rule fixed before results. Small differences are uncertain.</p><h2>Every scheduled game</h2>${table(['Kingdom','Seat 1','Seat 2','Status','VP','Player turns'],report.games.map(g => [g.kingdomId,...g.bots.map(name),g.result.status,g.result.scores?.join(' : '),g.result.turns.join(' : ')]))}<small>Execution source: <code>${esc(report.sourceDigest)}</code>. Seeds and replay states stay in private researcher files.</small></html>`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Use node app/scripts/baseline-report.js PRIVATE_RUN_DIRECTORY');
  const directory = path.resolve(process.argv[2]);
  const report = JSON.parse(await readFile(path.join(directory,'report.json'),'utf8'));
  if (report.mode !== 'scripted_baseline_evaluation') throw new Error('baseline_report_required');
  await writeFile(path.join(directory,'index.html'),renderBaselineReport(report),{mode:0o600});
  console.log(path.join(directory,'index.html'));
}
