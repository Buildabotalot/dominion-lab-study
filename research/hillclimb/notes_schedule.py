"""Build the private game schedule for the notes study from the frozen protocol and a root secret.

    HILLCLIMB_ROOT_SECRET=... python3 research/hillclimb/notes_schedule.py --out private/notes-study/schedule.json

The output holds deal seeds, so it stays under private/ and never enters git or a prompt.
"""
import argparse
import json
import os
import random
from pathlib import Path

import splits


def build(protocol, secret):
    p, split = protocol['practice'], splits.kingdom_split(protocol)
    fixed, n = split['fixed'][0], protocol['practice']['new_blocks_per_panel']
    practice = {}
    for lineage in range(p['notes_lineages']):
        rng = random.Random(f'notes-practice:{lineage}')
        bots = (p['bots'] * (p['notes_games'] // len(p['bots']) + 1))[:p['notes_games']]
        seats = ([True, False] * (p['notes_games'] // 2 + 1))[:p['notes_games']]
        rng.shuffle(bots)
        rng.shuffle(seats)
        practice[str(lineage)] = [
            {'id': f'practice:{lineage}:{i}', 'block': f'practice:{lineage}:{i}', 'panel': 'practice', 'kingdom': list(fixed),
             'seed': splits.deal_seed(secret, 'notes-practice', lineage, i), 'opponent': bots[i], 'model_first': seats[i]}
            for i in range(p['notes_games'])]
    # Games past notes_games for the pairs that play on. A separate list, so the first notes_games stay exactly as they were.
    extra, more = p['pairs']['longer_games'] - p['notes_games'], {}
    for lineage in range(p['notes_lineages']):
        rng = random.Random(f'notes-practice-more:{lineage}')
        bots = (p['bots'] * (extra // len(p['bots']) + 1))[:extra]
        seats = ([True, False] * (extra // 2 + 1))[:extra]
        rng.shuffle(bots)
        rng.shuffle(seats)
        more[str(lineage)] = [
            {'id': f'practice:{lineage}:{i}', 'block': f'practice:{lineage}:{i}', 'panel': 'practice', 'kingdom': list(fixed),
             'seed': splits.deal_seed(secret, 'notes-practice', lineage, i), 'opponent': bots[i - p['notes_games']], 'model_first': seats[i - p['notes_games']]}
            for i in range(p['notes_games'], p['pairs']['longer_games'])]
    panels = {
        'familiar': splits.eval_schedule('familiar', [fixed], p['bots'], secret, deals_per_kingdom=p['familiar_deals']),
        'new_combos': splits.eval_schedule('new_combos', split['test_seen'][:n], p['bots'], secret),
        'new_cards': splits.eval_schedule('new_cards', split['test_new'][:n], p['bots'], secret),
    }
    for games in panels.values():
        for g in games:
            g['id'] = f"{g['block']}:{g['opponent']}:{'first' if g['model_first'] else 'second'}"
    return {'protocol_version': protocol['version'], 'practice': practice, 'practice_more': more, 'tests': panels}


def positions(protocol, secret):
    """Scripted games to mine for positions with a provable best move. Train and test kingdoms never overlap."""
    t, split = protocol['training']['position_tasks'], splits.kingdom_split(protocol)
    n = protocol['practice']['new_blocks_per_panel']

    def games(name, kingdoms, count):
        rng = random.Random(f'positions:{name}')
        return [{'id': f'{name}:{i}', 'kingdom': list(rng.choice(kingdoms)), 'seed': splits.deal_seed(secret, 'positions', name, i),
                 'first': i % 2, 'profiles': [{'family': rng.choice(t['bots'])}, {'family': rng.choice(t['bots'])}]} for i in range(count)]
    return {'train': games('train', split['train'], t['train_games']),
            'test': games('test', split['test_seen'][:n] + split['test_new'][:n], t['test_games'])}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--positions-out', type=Path, help='also write the schedule of scripted games to mine for positions')
    args = parser.parse_args()
    secret = os.environ.get('HILLCLIMB_ROOT_SECRET', '')
    if args.positions_out:
        args.positions_out.parent.mkdir(parents=True, exist_ok=True)
        args.positions_out.write_text(json.dumps(positions(splits.load_protocol(), secret)))
        os.chmod(args.positions_out, 0o600)
    schedule = build(splits.load_protocol(), secret)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(schedule))
    os.chmod(args.out, 0o600)
    print(f"practice games: {sum(len(v) for v in schedule['practice'].values())}; "
          f"test games per condition: {({k: len(v) for k, v in schedule['tests'].items()})}")
