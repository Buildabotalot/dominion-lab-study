"""Paired statistics and cost estimates for the hill-climb study. Standard library only."""
import math
import random
import statistics


def unit_means(rows, unit='block', value='points'):
    """Average games into independent units, for example kingdom-deal blocks."""
    groups = {}
    for row in rows:
        groups.setdefault(row[unit], []).append(row[value])
    return {u: statistics.fmean(v) for u, v in groups.items()}


def paired_differences(a, b):
    """a, b: {unit: score} for two arms on the same units. Returns a[u] - b[u] in unit order."""
    if a.keys() != b.keys() or not a:
        raise ValueError('both arms must cover the same, non-empty set of units')
    return [a[u] - b[u] for u in sorted(a)]


def bootstrap_ci(differences, resamples=10000, confidence=0.95, seed=0):
    """Mean paired difference with a percentile bootstrap interval over units."""
    if len(differences) < 2:
        raise ValueError('need at least two units')
    rng, n = random.Random(seed), len(differences)
    means = sorted(statistics.fmean(rng.choices(differences, k=n)) for _ in range(resamples))
    tail = (1 - confidence) / 2
    return {'mean': statistics.fmean(differences), 'low': means[int(tail * resamples)],
            'high': means[min(resamples - 1, int((1 - tail) * resamples))], 'units': n}


# Two-sided 95% Student t quantiles for 1 to 30 degrees of freedom.
T975 = (12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131,
        2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042)


def t_interval(values):
    """Mean with a 95% t interval, for a handful of independent units such as notebooks."""
    if len(values) < 2:
        raise ValueError('need at least two units')
    n, mean = len(values), statistics.fmean(values)
    half = (T975[n - 2] if n - 2 < len(T975) else 1.96) * statistics.stdev(values) / math.sqrt(n)
    return {'mean': mean, 'low': mean - half, 'high': mean + half, 'units': n}


def beats(a, b, **kwargs):
    """True when the whole interval for a minus b is above zero."""
    return bootstrap_ci(paired_differences(a, b), **kwargs)['low'] > 0


def minimum_detectable_effect(unit_sd, units, correlation=0.5):
    """Smallest true paired difference caught 80% of the time at 95% confidence.

    unit_sd is the spread of one arm's unit scores. correlation is between arms on the same unit.
    """
    return 2.8 * unit_sd * math.sqrt(2 * (1 - correlation)) / math.sqrt(units)


def dose_response(skill, transfer):
    """Pearson correlation and least-squares slope of transfer score against game skill across checkpoints."""
    if len(skill) != len(transfer) or len(skill) < 3:
        raise ValueError('need at least three checkpoints')
    mx, my = statistics.fmean(skill), statistics.fmean(transfer)
    sxx = sum((x - mx) ** 2 for x in skill)
    syy = sum((y - my) ** 2 for y in transfer)
    sxy = sum((x - mx) * (y - my) for x, y in zip(skill, transfer))
    if sxx == 0:
        raise ValueError('game skill did not vary across checkpoints')
    return {'slope': sxy / sxx, 'correlation': sxy / math.sqrt(sxx * syy) if syy else 0.0}


def highest_claim(rungs):
    """rungs: ordered [(name, passed)]. Claims stop at the first rung that fails."""
    claim = None
    for name, passed in rungs:
        if not passed:
            break
        claim = name
    return claim


def game_cost(protocol, model, train):
    """USD for one game on `model`, from the token assumptions in the protocol."""
    t, p = protocol['token_assumptions'], protocol['prices_usd_per_million_tokens'][model]
    prompt, reply = t['decisions_per_game'] * t['prompt_tokens'], t['decisions_per_game'] * t['output_tokens']
    return (prompt * p['prefill'] + reply * p['sample'] + (prompt + reply) * p['train'] * bool(train)) / 1_000_000


def study_games(protocol):
    """Dominion games in one training seed: {'rl_arm': games per RL arm, 'evaluation': all evaluation games}."""
    t, e, o = protocol['training'], protocol['evaluation'], protocol['opponents']
    panel = e['blocks_per_panel'] * e['deals_per_kingdom'] * 2 * (len(o['test_seen']) + len(o['test_held_out']))
    final = 3 * 4 * panel  # three arms on four panels: real names, renamed, changed costs, new cards
    dose = (len(t['dose_response_steps']) - 2) * panel
    dev = 2 * (t['max_steps'] // t['dev_eval_every']) * e['dev_kingdoms'] * 2 * len(o['test_seen'])
    return {'rl_arm': t['groups_per_step'] * t['games_per_group'] * t['max_steps'], 'evaluation': final + dose + dev}


def runner_hours(protocol, train_game_seconds, eval_game_seconds):
    """Wall-clock hours for one seed, from wall seconds per game measured in the smoke run at full concurrency."""
    games = study_games(protocol)
    return (2 * games['rl_arm'] * train_game_seconds + games['evaluation'] * eval_game_seconds) / 3600


def choose_preset(protocol, train_game_seconds, eval_game_seconds):
    """'standard', 'lean', or None when even the lean study exceeds the runner's hour limit."""
    from splits import apply_preset
    for name in ('standard', 'lean'):
        if runner_hours(apply_preset(protocol, name), train_game_seconds, eval_game_seconds) <= protocol['runner']['seed_hours_limit']:
            return name
    return None


def study_cost(protocol, model):
    """Rough USD per training seed at a model's list price: two RL arms plus the Dominion evaluation games."""
    games = study_games(protocol)
    arm_games, eval_games = games['rl_arm'], games['evaluation']
    return {'model': model, 'training_game_usd': game_cost(protocol, model, True), 'eval_game_usd': game_cost(protocol, model, False),
            'games_per_rl_arm': arm_games, 'eval_games': eval_games,
            'two_rl_arms_usd': 2 * arm_games * game_cost(protocol, model, True),
            'eval_usd': eval_games * game_cost(protocol, model, False)}


if __name__ == '__main__':
    from splits import load_protocol
    protocol = load_protocol()
    print(f"{'model':52} {'train game':>10} {'eval game':>10} {'2 RL arms':>10} {'evals':>8} {'seed total':>10}")
    for name in protocol['prices_usd_per_million_tokens']:
        if name == 'source':
            continue
        c = study_cost(protocol, name)
        print(f"{name:52} {c['training_game_usd']:>10.4f} {c['eval_game_usd']:>10.4f} {c['two_rl_arms_usd']:>10.2f} "
              f"{c['eval_usd']:>8.2f} {c['two_rl_arms_usd'] + c['eval_usd']:>10.2f}")
