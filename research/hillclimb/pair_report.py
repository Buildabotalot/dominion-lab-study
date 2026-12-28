"""Score the pair-practice study: a notebook written from games against a peer, tested against opponents it never met.

    python3 research/hillclimb/pair_report.py private/notes-study/pairs --out private/notes-study/pairs/public-report

Reads tests.jsonl and practice.jsonl. Writes results.json and summary.md, which hold no seeds, prompts or replies.
The notebook is the unit: each pair's tested agent gives one score per kind of opponent, and intervals are over notebooks.
It also scores the follow-ups: a study that played on to a later notebook, and the hand-written expert notebook.
"""
import argparse
import json
import re
import statistics
from pathlib import Path

import splits
import stats
from retention import per_turn, score

OPPONENTS = {'model': 'an unpracticed copy of the model', 'bots': 'the scripted bots it never practiced with'}


def kind(row):
    return 'model' if row['opponent'] == 'model' else 'bots'


def by_notebook(rows, condition, opponent, value=score):
    """{pair: mean score} for one condition against one kind of opponent."""
    groups = {}
    for r in rows:
        if r['condition'] == condition and kind(r) == opponent:
            groups.setdefault(r['lineage'], []).append(value(r))
    return {pair: statistics.fmean(v) for pair, v in groups.items()}


def interval(values):
    return stats.t_interval(values) if len(values) >= 2 else None


def compare(rows, last, opponent, value=score, first='n0'):
    """The unpracticed benchmark, the notebooks before and after practice, and the gain, against one kind of opponent."""
    fresh = [value(r) for r in rows if r['condition'] == 'empty' and kind(r) == opponent]
    before, after = by_notebook(rows, first, opponent, value), by_notebook(rows, last, opponent, value)
    pairs = sorted(set(before) & set(after))
    benchmark = statistics.fmean(fresh) if fresh else None
    gain = interval([after[p] - before[p] for p in pairs])
    return {'benchmark': benchmark, 'benchmark_games': len(fresh),
            'before': interval(list(before.values())), 'after': interval([after[p] for p in pairs]),
            'gain': gain and {**gain, 'gained': sum(after[p] > before[p] for p in pairs)},
            'beat_benchmark': None if benchmark is None or not pairs else sum(after[p] > benchmark for p in pairs),
            'by_pair': {str(p): {'before': before[p], 'after': after[p]} for p in pairs}}


def practice_record(practice):
    """{pair: wins, losses and ties of the tested agent against its partner}. The last row wins if a game was replayed."""
    games = {}
    for r in practice:
        if r.get('agent') == 'a' and r['status'] == 'completed':
            games[(r['pair'], r['game'])] = r['points']
    record = {}
    for (pair, _), points in sorted(games.items()):
        entry = record.setdefault(str(pair), {'won': 0, 'lost': 0, 'tied': 0})
        entry['won' if points == 1 else 'lost' if points == 0 else 'tied'] += 1
    return record


def expert(rows):
    """The hand-written notebook against each kind of opponent. Deals are the unit: one block is one deal from both seats."""
    out = {}
    for opponent in OPPONENTS:
        mine = [r for r in rows if r['condition'] == 'expert' and kind(r) == opponent]
        blocks = {}
        for r in mine:
            blocks.setdefault(r['block'], []).append(score(r))
        if mine:
            out[opponent] = {**(interval([statistics.fmean(v) for v in blocks.values()]) or {'mean': statistics.fmean(score(r) for r in mine)}), 'games': len(mine),
                             'by_bot': {bot: statistics.fmean(score(r) for r in mine if r['opponent'] == bot) for bot in sorted({r['opponent'] for r in mine})}}
    return out


def analyze(rows, practice, protocol):
    usable = [r for r in rows if r['status'] == 'completed']
    # Every notebook age that was tested. A study that played on has two: the first study's last notebook and the later one.
    tested = sorted({int(r['condition'][1:]) for r in usable if re.fullmatch(r'n[1-9]\d*', r['condition'])})
    games = tested[-1] if tested else protocol['practice']['notes_games']
    last = f'n{games}'
    fallbacks, decisions = sum(r['invalid'] for r in usable), sum(r['decisions'] for r in usable)
    retries = sum(r['retried_decisions'] for r in usable)
    fresh_bots = [r for r in usable if r['condition'] == 'empty' and kind(r) == 'bots']
    return {'games': len(rows), 'unfinished': len(rows) - len(usable), 'forfeits': sum(r['forfeit'] for r in usable),
            'practice_games': games, 'invalid_reply_rate': (retries + fallbacks) / (decisions + retries) if decisions else None,
            'benchmark_by_bot': {bot: statistics.fmean(score(r) for r in fresh_bots if r['opponent'] == bot)
                                 for bot in sorted({r['opponent'] for r in fresh_bots})},
            'match_points': {opponent: compare(usable, last, opponent) for opponent in OPPONENTS},
            'per_turn_against_bots': compare(usable, last, 'bots', per_turn),
            'earlier': {str(n): {opponent: {'after': compare(usable, f'n{n}', opponent)['after'], 'change_since': compare(usable, last, opponent, first=f'n{n}')['gain']}
                                 for opponent in OPPONENTS} for n in tested[:-1]},
            'expert': expert(usable),
            'practice_record': practice_record(practice)}


def summarize(report):
    def line(effect, signed=False):
        if not effect:
            return 'not run yet'
        form = '+.3f' if signed else '.3f'
        return f"{effect['mean']:{form}} (95% interval {effect['low']:{form}} to {effect['high']:{form}}, {effect['units']} notebooks)"

    games, rate = report['practice_games'], report['invalid_reply_rate']
    points, turn = report['match_points'], report['per_turn_against_bots']
    out = ['# Expert notebook results' if report['expert'] and not points['model']['before'] else '# Pair practice results', '',
           f"Test games scored: {report['games'] - report['unfinished']}. Forfeits: {report['forfeits']}. "
           f"Invalid decision replies: {'unavailable' if rate is None else f'{rate:.1%}'}.", '',
           '## Benchmark: the model with no practice and no notebook (match points)', '']
    model, bots = points['model'], points['bots']
    out.append('- Against a copy of itself: ' + ('not run yet' if model['benchmark'] is None else f"{model['benchmark']:.3f} over {model['benchmark_games']} games")
               + '. Two equal players average 0.500 over many deals, so this shows how these deals fall.')
    out.append('- Against the scripted bots: ' + ('not run yet' if bots['benchmark'] is None else f"{bots['benchmark']:.3f} over {bots['benchmark_games']} games ("
               + ', '.join(f'{bot} {value:.2f}' for bot, value in report['benchmark_by_bot'].items()) + ')'))
    if report['expert']:
        out += ['', '## The hand-written expert notebook, with no practice (match points, 95% interval over deals)', '']
        for opponent, name in OPPONENTS.items():
            entry = report['expert'].get(opponent)
            detail = '' if not entry or opponent == 'model' else ' (' + ', '.join(f'{bot} {value:.2f}' for bot, value in entry['by_bot'].items()) + ')'
            out.append(f'- Against {name}: ' + ('not run yet' if not entry else f"{entry['mean']:.3f}"
                       + (f" ({entry['low']:.3f} to {entry['high']:.3f})" if 'low' in entry else '') + f" over {entry['games']} games{detail}"))
        if not points['model']['before']:
            return '\n'.join(out) + '\n'
    out += ['', f'## After {games} practice games against its partner (the frozen notebook in a fresh copy of the model)', '']
    for opponent, name in OPPONENTS.items():
        entry = points[opponent]
        beat = '' if entry['beat_benchmark'] is None else f"; {entry['beat_benchmark']} of {entry['after']['units']} notebooks beat the benchmark"
        out.append(f"- Against {name}: {line(entry['after'])}{beat}")
    out += ['', f'## Gain from practice (notebook after {games} games minus the notebook written before any game)', '']
    for opponent, name in OPPONENTS.items():
        gain = points[opponent]['gain']
        out.append(f"- Against {name}: {line(gain, signed=True)}" + (f"; {gain['gained']} of {gain['units']} notebooks gained" if gain else ''))
    out += ['', '## Second measure against the bots: victory points per own turn', '']
    out.append('- Benchmark: ' + ('not run yet' if turn['benchmark'] is None else f"{turn['benchmark']:.2f}") + f". After practice: {line(turn['after'])}")
    out.append(f"- Gain from practice: {line(turn['gain'], signed=True)}" + (f"; {turn['gain']['gained']} of {turn['gain']['units']} notebooks gained" if turn['gain'] else ''))
    for n, entry in report['earlier'].items():
        out += ['', f'## The same notebooks after {n} games, and the change from {n} to {games} games', '']
        for opponent, name in OPPONENTS.items():
            change = entry[opponent]['change_since']
            out.append(f"- Against {name}: {line(entry[opponent]['after'])}; change {line(change, signed=True)}"
                       + (f"; {change['gained']} of {change['units']} notebooks gained" if change else ''))
    if model['by_pair'] or report['practice_record']:
        out += ['', '## Each pair: match points before and after practice, and the practice record against its partner', '']
        for pair in sorted(set(model['by_pair']) | set(bots['by_pair']) | set(report['practice_record']), key=int):
            parts = [f"against a copy {e['before']:.2f} to {e['after']:.2f}" for e in [model['by_pair'].get(pair)] if e]
            parts += [f"against the bots {e['before']:.2f} to {e['after']:.2f}" for e in [bots['by_pair'].get(pair)] if e]
            parts += [f"practice won {e['won']}, lost {e['lost']}, tied {e['tied']}" for e in [report['practice_record'].get(pair)] if e]
            out.append(f"- Pair {pair}: " + '; '.join(parts))
    return '\n'.join(out) + '\n'


def read(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line] if path.exists() else []


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    report = analyze(read(args.run / 'tests.jsonl'), read(args.run / 'practice.jsonl'), splits.load_protocol())
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / 'results.json').write_text(json.dumps(report, indent=2))
    (args.out / 'summary.md').write_text(summarize(report))
    print(summarize(report))
