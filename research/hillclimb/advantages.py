"""Turn game results into per-token training signal for Tinker's RL losses.

A group is several plays of the same deal. Each game is scored against its group's mean,
so shuffle luck that every game in the group shared cancels out.
"""
import random
import statistics


def reward(result, spec):
    """result: {'points': 1 | 0.5 | 0, 'milestone_turn': own turns when the deck first reached milestone VP or None, 'invalid': count}.

    Winning sets the base. Speed adds up to speed_weight, in wins and losses alike, so a faster build is always worth more.
    """
    if result['points'] not in (spec['win'], spec['draw'], spec['loss']):
        raise ValueError('points must be a win, draw or loss value')
    turn = result.get('milestone_turn')
    speed = 0.0 if turn is None else max(0.0, min(1.0, (spec['slow_turn'] - turn) / (spec['slow_turn'] - spec['fast_turn'])))
    return result['points'] + spec['speed_weight'] * speed - spec['invalid_penalty'] * result.get('invalid', 0)


def group_advantages(groups):
    """groups: list of lists of rewards. Returns the same shape, centered per group and scaled per batch."""
    if any(len(g) < 2 for g in groups):
        raise ValueError('each group needs at least two games')
    centered = [[r - statistics.fmean(g) for r in g] for g in groups]
    flat = [a for g in centered for a in g]
    scale = statistics.pstdev(flat)
    if scale < 1e-8:  # every group tied: nothing to learn from this batch
        return [[0.0] * len(g) for g in groups]
    return [[a / scale for a in g] for g in centered]


def shuffled(groups, seed):
    """Shuffled-reward control: the same rewards, dealt out to games at random across the batch."""
    flat = [r for g in groups for r in g]
    random.Random(seed).shuffle(flat)
    it = iter(flat)
    return [[next(it) for _ in g] for g in groups]


def rl_row(prompt_tokens, output_tokens, output_logprobs, advantage):
    """One decision as inputs for forward_backward(..., 'importance_sampling').

    Tinker's RL losses accept exactly target_tokens, logprobs and advantages.
    Prompt positions carry zero advantage, so only the sampled reply is reinforced.
    """
    if not prompt_tokens or not output_tokens or len(output_tokens) != len(output_logprobs):
        raise ValueError('need a prompt, a reply and one log-probability per reply token')
    tokens, pad = list(prompt_tokens) + list(output_tokens), len(prompt_tokens) - 1
    return {'model_input': tokens[:-1], 'target_tokens': tokens[1:],
            'logprobs': [0.0] * pad + [float(x) for x in output_logprobs],
            'advantages': [0.0] * pad + [float(advantage)] * len(output_tokens)}


def batch_rows(groups, rewards, control_seed=None):
    """groups: list of lists of games, each game {'decisions': [{'prompt_tokens','output_tokens','output_logprobs'}]}.

    rewards mirrors groups. Pass control_seed to build the shuffled-reward control batch.
    Decisions answered by the fallback rule have no sampled reply and must be left out by the caller.
    """
    if control_seed is not None:
        rewards = shuffled(rewards, control_seed)
    rows = []
    for games, advantages in zip(groups, group_advantages(rewards), strict=True):
        for game, advantage in zip(games, advantages, strict=True):
            rows += [rl_row(d['prompt_tokens'], d['output_tokens'], d['output_logprobs'], advantage) for d in game['decisions']]
    return rows


def forecast_advantages(scores, control_seed=None):
    """scores: one value per decision in the batch, each {'coins': x | None, 'win': y | None} or None.

    Returns one number per decision: how much better its forecasts were than the batch average, in standard deviations.
    A decision with nothing resolvable gets 0. Pass control_seed for the shuffled control.
    """
    def value(score):
        parts = [v for v in (score or {}).values() if v is not None]
        return statistics.fmean(parts) if parts else None
    values = [value(s) for s in scores]
    known = [v for v in values if v is not None]
    if len(known) < 2 or statistics.pstdev(known) < 1e-8:
        return [0.0] * len(values)
    mean, scale = statistics.fmean(known), statistics.pstdev(known)
    out = [0.0 if v is None else (v - mean) / scale for v in values]
    if control_seed is not None:
        random.Random(control_seed).shuffle(out)
    return out


def batch_rows_with_forecasts(groups, rewards, weight, control_seed=None):
    """Like batch_rows, plus a per-decision bonus for forecasts that came true.

    Each decision also needs 'forecast_score'. Every decision in a game shares the game's advantage;
    the forecast term is what tells one decision in that game from another.
    """
    if control_seed is not None:
        rewards = shuffled(rewards, control_seed)
    decisions = [d for games in groups for game in games for d in game['decisions']]
    bonus = iter(forecast_advantages([d.get('forecast_score') for d in decisions], control_seed))
    rows = []
    for games, advantages in zip(groups, group_advantages(rewards), strict=True):
        for game, advantage in zip(games, advantages, strict=True):
            rows += [rl_row(d['prompt_tokens'], d['output_tokens'], d['output_logprobs'], advantage + weight * next(bonus)) for d in game['decisions']]
    return rows
