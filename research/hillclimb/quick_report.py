"""Score the two quick follow-ups to pair practice.

    python3 research/hillclimb/quick_report.py private/notes-study/replay --out private/notes-study/replay/public-report

replay: notebooks rewritten through saved games, one arm per write-up variant, tested against the bots. The notebook is
the unit, and each arm is compared with the notebook the same pair wrote while it played those games.
expert-transfer: the expert notebook and no notebook on new kingdoms. One kingdom's deal is the unit.
Reads tests.jsonl and, for the replay, replay-arms.json and paid-usage.json. Writes results.json and summary.md,
which hold no seeds, prompts or replies.
"""
import argparse
import json
import re
import statistics
from pathlib import Path

import stats
from retention import PANEL_NAMES, block_means, per_turn, score

ARM = 'replay-'
ARM_NAMES = {'same': 'the same write-up as in practice', 'coins': 'with the by-coin comparison',
             'small': 'written by the bigger model', 'small-coins': 'written by the bigger model, with the by-coin comparison'}


def interval(values):
    return stats.t_interval(values) if len(values) >= 2 else None


def by_notebook(rows, condition, ids, value=score):
    """{pair: mean score against the bots} over the games in `ids`."""
    groups = {}
    for r in rows:
        if r['condition'] == condition and r['opponent'] != 'model' and r['id'] in ids:
            groups.setdefault(r['lineage'], []).append(value(r))
    return {pair: statistics.fmean(v) for pair, v in groups.items()}


def paired(after, before):
    pairs = sorted(set(after) & set(before))
    gain = interval([after[p] - before[p] for p in pairs])
    return gain and {**gain, 'higher': sum(after[p] > before[p] for p in pairs)}


def replay(rows):
    """Each arm against the bots, and its difference from the notebook written during practice and from the control arm."""
    found = {r['condition'][len(ARM):] for r in rows if r['condition'].startswith(ARM)}
    arms = [arm for arm in ARM_NAMES if arm in found] + sorted(found - set(ARM_NAMES))
    if not arms:
        return None
    ids = {r['id'] for r in rows if r['condition'].startswith(ARM)}
    ages = sorted({int(r['condition'][1:]) for r in rows if re.fullmatch(r'n[1-9]\d*', r['condition'])})
    live = by_notebook(rows, f'n{ages[-1]}', ids) if ages else {}
    scores = {arm: by_notebook(rows, ARM + arm, ids) for arm in arms}
    out = {'games_per_notebook': len(ids), 'practice_notebook': interval(list(live.values())), 'arms': {}}
    for arm in arms:
        mine = scores[arm]
        out['arms'][arm] = {'score': interval(list(mine.values())), 'per_turn': interval(list(by_notebook(rows, ARM + arm, ids, per_turn).values())),
                            'against_practice_notebook': paired(mine, live),
                            'against_same': None if arm == 'same' or 'same' not in scores else paired(mine, scores['same']),
                            'by_pair': {str(p): mine[p] for p in sorted(mine)}}
    out['practice_by_pair'] = {str(p): live[p] for p in sorted(live)}
    return out


def transfer(rows):
    """The expert notebook and no notebook on each new-kingdom panel, with the paired difference over kingdoms."""
    out = {}
    for panel in ('new_combos', 'new_cards'):
        mine = [r for r in rows if r['panel'] == panel]
        empty, expert = block_means(mine, 'empty', panel), block_means(mine, 'expert', panel)
        if not empty and not expert:
            continue
        shared = sorted(set(empty) & set(expert))
        bots = sorted({r['opponent'] for r in mine})
        out[panel] = {'empty': interval(list(empty.values())), 'expert': interval(list(expert.values())),
                      'difference': interval([expert[b] - empty[b] for b in shared]),
                      'games': {c: sum(r['condition'] == c for r in mine) for c in ('empty', 'expert')},
                      'by_bot': {c: {bot: statistics.fmean(score(r) for r in mine if r['condition'] == c and r['opponent'] == bot)
                                     for bot in bots if any(r['condition'] == c and r['opponent'] == bot for r in mine)} for c in ('empty', 'expert')}}
    return out or None


def analyze(rows, arms=(), paid=None):
    usable = [r for r in rows if r['status'] == 'completed']
    # A replay folder also holds the test games of the study it replays. The counts below are for this stage's own games.
    rows = [r for r in rows if r['condition'].startswith(ARM)] or rows
    own = [r for r in rows if r['status'] == 'completed']
    fallbacks, decisions = sum(r['invalid'] for r in own), sum(r['decisions'] for r in own)
    retries = sum(r['retried_decisions'] for r in own)
    return {'games': len(rows), 'unfinished': len(rows) - len(own), 'forfeits': sum(r['forfeit'] for r in own),
            'invalid_reply_rate': (retries + fallbacks) / (decisions + retries) if decisions else None,
            'replay': replay(usable), 'transfer': transfer(usable),
            'stopped_arms': {a['arm']: a['failed'] for a in arms if a.get('failed')}, 'paid': paid}


def summarize(report):
    def line(effect, signed=False, units='notebooks'):
        if not effect:
            return 'not run yet'
        form = '+.3f' if signed else '.3f'
        return f"{effect['mean']:{form}} (95% interval {effect['low']:{form}} to {effect['high']:{form}}, {effect['units']} {units})"

    rate = report['invalid_reply_rate']
    out = ['# Quick follow-up results', '',
           f"Test games scored: {report['games'] - report['unfinished']}. Forfeits: {report['forfeits']}. "
           f"Invalid decision replies: {'unavailable' if rate is None else f'{rate:.1%}'}."]
    done = report['replay']
    if done:
        out += ['', f"## Notebooks rewritten from saved games, against the scripted bots (match points, {done['games_per_notebook']} games a notebook)", '',
                f"- The notebook each pair wrote while it played these games: {line(done['practice_notebook'])}"]
        for arm, entry in done['arms'].items():
            out.append(f"- Rewritten, {ARM_NAMES.get(arm, arm)}: {line(entry['score'])}")
        out += ['', '## Difference from the notebook written during practice, same pair and same test games', '']
        for arm, entry in done['arms'].items():
            gain = entry['against_practice_notebook']
            out.append(f"- {ARM_NAMES.get(arm, arm).capitalize()}: {line(gain, signed=True)}" + (f"; {gain['higher']} of {gain['units']} notebooks scored higher" if gain else ''))
        if any(entry['against_same'] for entry in done['arms'].values()):
            out += ['', '## Difference from the rewrite with the same write-up, which shows what each change adds', '']
            for arm, entry in done['arms'].items():
                gain = entry['against_same']
                if gain:
                    out.append(f"- {ARM_NAMES.get(arm, arm).capitalize()}: {line(gain, signed=True)}; {gain['higher']} of {gain['units']} notebooks scored higher")
        out += ['', '## Each pair: the practice notebook, then each rewrite', '']
        for pair in sorted(done['practice_by_pair'] or next(iter(done['arms'].values()))['by_pair'], key=int):
            parts = [f"practice {done['practice_by_pair'][pair]:.2f}"] if pair in done['practice_by_pair'] else []
            parts += [f"{arm} {entry['by_pair'][pair]:.2f}" for arm, entry in done['arms'].items() if pair in entry['by_pair']]
            out.append(f"- Pair {pair}: " + ', '.join(parts))
    for arm, reason in report['stopped_arms'].items():
        out += ['', f"The {arm} arm stopped before its notebooks were written ({reason}), so it has no score."]
    if report['paid']:
        paid = report['paid']
        out += ['', f"Paid writer: {paid['requests']} requests, ${paid['usd']:.2f} of a ${paid['cap_usd']:.2f} cap."]
    moved = report['transfer']
    if moved:
        out += ['', '## The expert notebook on kingdoms it was not written for (match points, 95% interval over kingdoms)']
        for panel, entry in moved.items():
            bots = lambda c: ', '.join(f'{bot} {value:.2f}' for bot, value in entry['by_bot'][c].items())
            out += ['', f'### {PANEL_NAMES[panel]}', '',
                    f"- No notebook: {line(entry['empty'], units='kingdoms')} over {entry['games']['empty']} games ({bots('empty')})",
                    f"- Expert notebook: {line(entry['expert'], units='kingdoms')} over {entry['games']['expert']} games ({bots('expert')})",
                    f"- Difference: {line(entry['difference'], signed=True, units='kingdoms')}"]
    return '\n'.join(out) + '\n'


def read(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line] if path.exists() else []


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    arms = json.loads((args.run / 'replay-arms.json').read_text()) if (args.run / 'replay-arms.json').exists() else []
    paid = json.loads((args.run / 'paid-usage.json').read_text()) if (args.run / 'paid-usage.json').exists() else None
    report = analyze(read(args.run / 'tests.jsonl'), arms, paid)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / 'results.json').write_text(json.dumps(report, indent=2))
    (args.out / 'summary.md').write_text(summarize(report))
    print(summarize(report))
