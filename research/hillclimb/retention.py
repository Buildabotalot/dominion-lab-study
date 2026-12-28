"""Score the notes study: fresh win rates, the gain from experience, and how much of it carries to new kingdoms.

Match points are the primary score. Points per own turn is a second, finer score for a model that rarely wins.
Each gain has two intervals: over blocks (these notebooks on other deals) and over notebooks (another notebook).

    python3 research/hillclimb/retention.py private/notes-study/run --out private/notes-study/run/public-report

Reads tests.jsonl. Writes results.json and summary.md, which hold no seeds, prompts or replies.
The independent unit is the block: one kingdom and deal, averaged over seats and opponents.
"""
import argparse
import json
import random
import statistics
from pathlib import Path

import splits
import stats

PANELS = ('familiar', 'new_combos', 'new_cards')
PANEL_NAMES = {'familiar': 'Practice kingdom, new deals', 'new_combos': 'New kingdoms from the 13-card pool', 'new_cards': 'New kingdoms including held-out cards'}


def score(row):
    """Match points for one game. A forfeit scores as a loss."""
    return 0.0 if row['forfeit'] else row['points']


def per_turn(row):
    """Victory points per own turn. A forfeit scores zero."""
    return 0.0 if row['forfeit'] else row['vp_own'] / max(1, row['turns_own'])


def block_means(rows, condition, panel, lineage=None, value=score):
    """{block: mean score}. With lineage=None, lineages are averaged within each block first."""
    picked = [r for r in rows if r['condition'] == condition and r['panel'] == panel and (lineage is None or r['lineage'] == lineage)]
    by_lineage = {}
    for r in picked:
        by_lineage.setdefault(r['lineage'], []).append({'block': r['block'], 'points': value(r)})
    per_lineage = [stats.unit_means(v) for v in by_lineage.values()]
    blocks = set().union(*per_lineage) if per_lineage else set()
    return {b: statistics.fmean(m[b] for m in per_lineage if b in m) for b in blocks}


def contrast(rows, a, b, panel, lineage=None, resamples=10000, value=score):
    """Paired difference a minus b on one panel, or None if either side is missing blocks."""
    x, y = block_means(rows, a, panel, lineage, value), block_means(rows, b, panel, None if b == 'empty' else lineage, value)
    if not x or x.keys() != y.keys():
        return None
    differences = stats.paired_differences(x, y)
    return {**stats.bootstrap_ci(differences, resamples=resamples), 'a': statistics.fmean(x.values()), 'b': statistics.fmean(y.values()),
            'differences': differences}


def ratio_ci(numerator, denominator, resamples=10000, confidence=0.95, seed=0):
    """Carry-over divided by learning gain. The two panels have different blocks, so each is resampled on its own."""
    rng, ratios = random.Random(seed), []
    for _ in range(resamples):
        d = statistics.fmean(rng.choices(denominator, k=len(denominator)))
        if d > 0:
            ratios.append(statistics.fmean(rng.choices(numerator, k=len(numerator))) / d)
    ratios.sort()
    tail = (1 - confidence) / 2
    return {'ratio': statistics.fmean(numerator) / statistics.fmean(denominator), 'low': ratios[int(tail * len(ratios))],
            'high': ratios[min(len(ratios) - 1, int((1 - tail) * len(ratios)))]}


def across_notebooks(by_lineage):
    """Mean gain over notebooks with a t interval. The notebook is the unit, so this speaks for a notebook not yet written."""
    gains = [e['mean'] for e in by_lineage.values() if e]
    if len(gains) < 2:
        return None
    return {**stats.t_interval(gains), 'gained': sum(g > 0 for g in gains)}


def new_card_counts(protocol):
    """{'panel:kingdom index': how many of the kingdom's cards are absent from the practice kingdom}. Public card facts only."""
    split, n = splits.kingdom_split(protocol), protocol['practice']['new_blocks_per_panel']
    fixed = set(split['fixed'][0])
    return {f'{panel}:{k}': len(set(kingdom) - fixed)
            for panel, kingdoms in (('new_combos', split['test_seen'][:n]), ('new_cards', split['test_new'][:n]))
            for k, kingdom in enumerate(kingdoms)}


def by_new_cards(rows, protocol, last):
    """Both new-kingdom panels regrouped by how many cards the practice kingdom never showed. Descriptive, no intervals."""
    counts, groups = new_card_counts(protocol), {}
    for r in rows:
        kingdom = r['block'].rsplit(':', 1)[0]
        if kingdom in counts and r['condition'] in ('n0', last):
            groups.setdefault(counts[kingdom], {}).setdefault(r['condition'], []).append(r)
    out = {}
    for count, arms in sorted(groups.items()):
        if 'n0' in arms and last in arms:
            before, after = statistics.fmean(map(score, arms['n0'])), statistics.fmean(map(score, arms[last]))
            out[str(count)] = {'kingdoms': len({r['block'] for r in arms[last]}), 'before': before, 'after': after, 'gain': after - before}
    return out


def analyze(rows, protocol, resamples=10000):
    usable = [r for r in rows if r['status'] == 'completed']
    last = f"n{max(protocol['practice']['notes_snapshots'])}"
    fallbacks = sum(r['invalid'] for r in usable)
    decisions = sum(r['decisions'] for r in usable)
    retries = sum(r['retried_decisions'] for r in usable) if all('retried_decisions' in r for r in usable) else None
    reply_rate = (retries + fallbacks) / (decisions + retries) if retries is not None and decisions else None
    report = {'games': len(rows), 'unfinished': len(rows) - len(usable), 'forfeits': sum(r['forfeit'] for r in usable),
              'practice_games': max(protocol['practice']['notes_snapshots']),
              'invalid_reply_rate': reply_rate, 'fallback_decisions': fallbacks, 'decisions': decisions}
    fresh = [r for r in usable if r['condition'] == 'empty']
    report['fresh_by_bot'] = {
        panel: {bot: statistics.fmean(score(r) for r in fresh if r['panel'] == panel and r['opponent'] == bot)
                for bot in sorted({r['opponent'] for r in fresh if r['panel'] == panel})}
        for panel in PANELS if any(r['panel'] == panel for r in fresh)}
    reached = [r['milestone_turn'] for r in fresh if r['milestone_turn'] is not None]
    report['fresh_speed'] = {'share_reaching_milestone': len(reached) / max(1, len(fresh)),
                             'mean_own_turns_to_milestone': statistics.fmean(reached) if reached else None}
    report['curve'] = {c: statistics.fmean(v.values()) for c in ('empty', *(f"n{n}" for n in protocol['practice']['notes_snapshots']))
                       if (v := block_means(usable, c, 'familiar'))}
    effects = {}
    for panel in PANELS:
        effects[panel] = {'experience': contrast(usable, last, 'n0', panel, resamples=resamples),
                          'notes_total': contrast(usable, last, 'empty', panel, resamples=resamples),
                          'by_lineage': {str(l): contrast(usable, last, 'n0', panel, lineage=l, resamples=resamples)
                                         for l in sorted({r['lineage'] for r in usable if r['lineage'] is not None})}}
    report['effects'] = effects
    report['across_notebooks'] = {panel: across_notebooks(effects[panel]['by_lineage']) for panel in PANELS}
    report['by_new_cards'] = by_new_cards(usable, protocol, last)
    # Older result files have no score or turn counts, so the second measure is reported only when every game has them.
    report['per_turn'] = None
    if usable and all('vp_own' in r and 'turns_own' in r and 'vp_opponent' in r and 'turns_opponent' in r for r in usable):
        report['per_turn'] = {}
        for panel in PANELS:
            mine = [r for r in fresh if r['panel'] == panel]
            gain = contrast(usable, last, 'n0', panel, resamples=resamples, value=per_turn)
            lineages = sorted({r['lineage'] for r in usable if r['lineage'] is not None})
            report['per_turn'][panel] = {
                'fresh': statistics.fmean(map(per_turn, mine)) if mine else None,
                'fresh_opponent': statistics.fmean(r['vp_opponent'] / max(1, r['turns_opponent']) for r in mine) if mine else None,
                'experience': gain,
                'across_notebooks': across_notebooks({l: contrast(usable, last, 'n0', panel, lineage=l, resamples=resamples, value=per_turn) for l in lineages})}
    learned = effects['familiar']['experience']
    report['retention'] = {}
    for panel in ('new_combos', 'new_cards'):
        carried = effects[panel]['experience']
        if learned and carried and learned['low'] > 0:
            report['retention'][panel] = ratio_ci(carried['differences'], learned['differences'], resamples=resamples)
        else:
            report['retention'][panel] = None  # no reliable learning gain, so there is nothing to retain
    return report


def summarize(report):
    def line(effect, unit='blocks'):
        return 'not run yet' if not effect else f"{effect['mean']:+.3f} (95% interval {effect['low']:+.3f} to {effect['high']:+.3f}, {effect['units']} {unit})"
    games = report['practice_games']
    rate = report['invalid_reply_rate']
    rate_text = 'unavailable' if rate is None else f'{rate:.1%}'
    out = ['# Notes study results', '', f"Games scored: {report['games'] - report['unfinished']}. Forfeits: {report['forfeits']}. "
           f"Invalid decision replies: {rate_text}. Fallback decisions: {report['fallback_decisions']}/{report['decisions']}.", '', '## Fresh model, no notebook: match points against each bot', '']
    for panel, bots in report['fresh_by_bot'].items():
        out.append(f"- {PANEL_NAMES[panel]}: " + ', '.join(f'{bot} {value:.2f}' for bot, value in bots.items()))
    speed = report['fresh_speed']
    if speed['mean_own_turns_to_milestone'] is not None:
        out.append(f"- Reached the 15-point milestone in {speed['share_reaching_milestone']:.0%} of games, in {speed['mean_own_turns_to_milestone']:.1f} own turns on average.")
    out += ['', '## Learning curve on the practice kingdom', '', ', '.join(f'{k} {v:.3f}' for k, v in report['curve'].items()) or 'not run yet', '',
            f'## Gain from {games} games of experience (frozen notebook after {games} games minus the notebook written before any game)', '']
    for panel in PANELS:
        out.append(f"- {PANEL_NAMES[panel]}: {line(report['effects'][panel]['experience'])}")
    if any(report['across_notebooks'].values()):
        out += ['', '## The same gain with the notebook as the unit (what another notebook would be expected to do)', '']
        for panel in PANELS:
            effect = report['across_notebooks'][panel]
            out.append(f"- {PANEL_NAMES[panel]}: {line(effect, 'notebooks')}" + (f"; {effect['gained']} of {effect['units']} notebooks gained" if effect else ''))
    if report['per_turn']:
        out += ['', '## Second measure: victory points per own turn', '']
        for panel in PANELS:
            turn = report['per_turn'][panel]
            base = '' if turn['fresh'] is None else f"fresh model {turn['fresh']:.2f}, its opponents {turn['fresh_opponent']:.2f}; "
            out.append(f"- {PANEL_NAMES[panel]}: {base}gain {line(turn['experience'])}"
                       + (f"; over notebooks {line(turn['across_notebooks'], 'notebooks')}" if turn['across_notebooks'] else ''))
    if report['by_new_cards']:
        out += ['', f'## New kingdoms by how many cards the practice kingdom never showed (match points, before and after {games} games)', '']
        for count, v in report['by_new_cards'].items():
            out.append(f"- {count} new: {v['before']:.3f} before, {v['after']:.3f} after, gain {v['gain']:+.3f} ({v['kingdoms']} kingdoms)")
    out += ['', '## Retention: share of the practice-kingdom gain that carries over', '']
    for panel, value in report['retention'].items():
        out.append(f"- {PANEL_NAMES[panel]}: " + ('no reliable gain on the practice kingdom, so there is nothing to retain' if value is None
                   else f"{value['ratio']:.0%} (95% interval {value['low']:.0%} to {value['high']:.0%})"))
    return '\n'.join(out) + '\n'


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('run', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    rows = [json.loads(line) for line in (args.run / 'tests.jsonl').read_text().splitlines() if line]
    report = analyze(rows, splits.load_protocol())
    for panel in (*report['effects'].values(), *(report['per_turn'] or {}).values()):  # keep the public file small
        for effect in (panel.get('experience'), panel.get('notes_total'), *panel.get('by_lineage', {}).values()):
            if effect:
                effect.pop('differences', None)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / 'results.json').write_text(json.dumps(report, indent=2))
    (args.out / 'summary.md').write_text(summarize(report))
    print(summarize(report))
