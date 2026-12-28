"""Frozen kingdom splits, private deal seeds and game schedules for the hill-climb study.

Public card choices live in protocol.json. Deal seeds are derived from a root secret that
stays under private/ and never enters git or a model prompt.
"""
import hashlib
import itertools
import json
import random
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load_protocol(path=HERE / 'protocol.json'):
    return json.loads(Path(path).read_text())


def apply_preset(protocol, name):
    """Return a copy of the protocol with a named preset's overrides merged in."""
    def merge(base, extra):
        return {**base, **{k: merge(base[k], v) if isinstance(v, dict) and isinstance(base.get(k), dict) else v
                           for k, v in extra.items()}}
    presets = protocol['presets']
    if name not in presets or name == 'rule':
        raise ValueError(f'unknown preset {name!r}')
    return {**merge(protocol, presets[name]), 'preset': name}


def kingdom_split(protocol):
    """Return {'train','dev','test_seen','test_new'}: lists of sorted 10-card tuples.

    train, dev and test_seen partition every kingdom built only from trained cards.
    Every test_new kingdom contains at least one held-out card.
    """
    cards, held = sorted(protocol['cards']['all']), set(protocol['cards']['held_out'])
    sizes, seed = protocol['kingdoms'], protocol['kingdoms']['split_seed']
    trained = [c for c in cards if c not in held]
    seen = list(itertools.combinations(trained, 10))
    random.Random(seed).shuffle(seen)
    fixed = tuple(sorted(protocol.get('fixed_kingdom', ())))
    if fixed:
        seen.remove(fixed)  # raises if the fixed kingdom uses a held-out card
    if sizes['train'] + sizes['dev'] + sizes['test_seen'] != len(seen):
        raise ValueError(f'split sizes must cover all {len(seen)} trained-card kingdoms')
    a, b = sizes['train'], sizes['train'] + sizes['dev']
    new = [k for k in itertools.combinations(cards, 10) if held & set(k)]
    random.Random(seed + 1).shuffle(new)
    return {'train': seen[:a], 'dev': seen[a:b], 'test_seen': seen[b:], 'test_new': new[:sizes['test_new']],
            'fixed': [fixed] if fixed else []}


def deal_seed(root_secret, *parts):
    """64 hex characters, the format the engine's newGame({seed}) accepts."""
    if not isinstance(root_secret, str) or len(root_secret) < 32:
        raise ValueError('root secret must be a private string of at least 32 characters')
    return hashlib.sha256('\x1f'.join([root_secret, *map(str, parts)]).encode()).hexdigest()


def eval_schedule(panel, kingdoms, opponents, root_secret, deals_per_kingdom=1):
    """Every block (kingdom, deal) is played from both seats against every opponent."""
    games = []
    for k, kingdom in enumerate(kingdoms):
        for d in range(deals_per_kingdom):
            seed = deal_seed(root_secret, 'eval', panel, k, d)
            for opponent in opponents:
                for model_first in (True, False):
                    games.append({'panel': panel, 'block': f'{panel}:{k}:{d}', 'kingdom': list(kingdom),
                                  'seed': seed, 'opponent': opponent, 'model_first': model_first})
    return games


def training_groups(protocol, split, root_secret, fit_seed, step):
    """One training step: groups_per_step contexts, each played games_per_group times.

    Games in a group share kingdom, deal, seat and opponent, so the group mean is a fair baseline.
    """
    t = protocol['training']
    rng = random.Random(f'{fit_seed}:{step}')
    groups = []
    for g in range(t['groups_per_step']):
        kingdom = rng.choice(split['fixed'] if t.get('kingdoms') == 'fixed' else split['train'])
        opponent, first = rng.choice(protocol['opponents']['train']), rng.random() < 0.5
        own = t.get('self_play')
        if own and step >= own['from_step'] and rng.random() < own['share_of_groups']:
            opponent = 'self'  # the learner's frozen checkpoint from own['opponent_lag_steps'] earlier
        context = {'kingdom': list(kingdom), 'seed': deal_seed(root_secret, 'train', fit_seed, step, g),
                   'opponent': opponent, 'model_first': first}
        groups.append([{**context, 'group': f'{fit_seed}:{step}:{g}', 'sample': i} for i in range(t['games_per_group'])])
    return groups
