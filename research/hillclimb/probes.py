"""Card-free reasoning probes with exact answers.

Four families cover the reasoning a deck-building game exercises, with every game word removed:
odds of a draw, expected value of a hand, when to stop investing, and how soon a race ends.
Items are generated from a seed, so a fresh test form can never have been seen in training
or in public data. Level 1 is easiest, level 3 hardest.
"""
import random
import re
from fractions import Fraction
from math import comb

FAMILIES = ('draw_odds', 'hand_value', 'invest_or_cash', 'race_timing')
INSTRUCTION = "Work it out, then end with one line in the form 'Answer: <number>'."


def at_least(total, marked, draw, need):
    """P(at least `need` marked items) when drawing `draw` of `total` without replacement."""
    return Fraction(sum(comb(marked, i) * comb(total - marked, draw - i) for i in range(need, min(draw, marked) + 1)), comb(total, draw))


def draw_odds(rng, level):
    total_max, draw_max = {1: (14, 4), 2: (18, 5), 3: (24, 7)}[level]
    while True:
        total = rng.randint(6, total_max)
        red = rng.randint(2, total - 2)
        draw = rng.randint(2, min(draw_max, total - 1))
        need = rng.randint(1, min(draw, red))
        exactly = level == 3 and rng.random() < 0.5
        p = at_least(total, red, draw, need) - (at_least(total, red, draw, need + 1) if exactly else 0)
        if 0 < p < 1:
            break
    text = (f'A bag holds {red} red and {total - red} blue tokens. You draw {draw} at once without looking. '
            f"What is the probability that {'exactly' if exactly else 'at least'} {need} of them {'is' if need == 1 else 'are'} red? "
            'Give a fraction or a decimal.')
    return text, p, Fraction(1, 200)


def hand_value(rng, level):
    counts = {value: rng.randint(2, 7 if level < 3 else 8) for value in (0, 1, 2)}
    if level >= 2:
        counts[3] = rng.randint(1, 3)
    hand = rng.randint(3, 5)
    parts = [f'{n} cards worth {v}' for v, n in sorted(counts.items())]
    text = f"A deck has {', '.join(parts[:-1])} and {parts[-1]}. "
    size, points, bonus_term = sum(counts.values()), sum(v * n for v, n in counts.items()), 0
    if level >= 2:
        stars, need, bonus = rng.randint(2, 4), level - 1, rng.randint(2, 4)
        size += stars
        bonus_term = bonus * at_least(size, stars, hand, need)
        text += (f'It also has {stars} star cards worth 0. A hand with at least {need} star '
                 f"card{'s' if need > 1 else ''} earns {bonus} bonus points. ")
    text += f'You draw {hand} cards at random without replacement. What is the expected total value of the hand? Give a decimal.'
    return text, hand * Fraction(points, size) + bonus_term, Fraction(1, 100)


def best_total(rounds, income, price, gain, step_up):
    """Most coins after the last round. Each round: collect, then optionally buy one machine."""
    def play(t, coins, machines, cost):
        if t == rounds:
            return coins
        coins += income + gain * machines
        keep = play(t + 1, coins, machines, cost)
        return max(keep, play(t + 1, coins - cost, machines + 1, cost + step_up)) if coins >= cost else keep
    return play(0, 0, 0, price)


def invest_or_cash(rng, level):
    rounds = rng.randint(*{1: (3, 5), 2: (6, 8), 3: (8, 10)}[level])
    income, price, gain = rng.randint(2, 6), rng.randint(3, 12), rng.randint(1, 4)
    step_up = rng.randint(1, 2) if level == 3 else 0
    rise = f' The price rises by {step_up} after each purchase.' if step_up else ''
    text = (f'You play {rounds} rounds. Each round you first collect {income} coins plus {gain} for every machine you own. '
            f'Then you may buy one machine for {price} coins if you can afford it.{rise} '
            'You start with 0 coins and no machines. What is the largest number of coins you can hold after the last round?')
    return text, Fraction(best_total(rounds, income, price, gain, step_up)), Fraction(0)


def turns_to_empty(piles, you, rival, change=None):
    """Total turns until any pile is empty. `you` and `rival` give crates removed from each pile per turn.

    change = (your_turn_number, new_rates): from that turn of yours on, you remove new_rates.
    """
    piles, turn, mine = list(piles), 0, 0
    while True:
        turn += 1
        if turn % 2:
            mine += 1
            rates = change[1] if change and mine >= change[0] else you
        else:
            rates = rival
        piles = [p - r for p, r in zip(piles, rates)]
        if min(piles) <= 0:
            return turn


def race_timing(rng, level):
    if level < 3:
        pile, a, b = rng.randint(20, 30 + 15 * level), rng.randint(1, 4), rng.randint(1, 4)
        change = (rng.randint(2, 4), (a + rng.randint(1, 3),)) if level == 2 else None
        faster = f' From your turn number {change[0]} on, you remove {change[1][0]} per turn instead.' if change else ''
        text = (f'A pile has {pile} crates. You and a rival take turns removing crates, and you go first. '
                f'You remove {a} per turn and the rival removes {b} per turn.{faster} The game ends the moment the pile is empty. ')
        answer = turns_to_empty((pile,), (a,), (b,), change)
    else:
        piles = (rng.randint(25, 60), rng.randint(25, 60))
        you, rival = (rng.randint(1, 4), rng.randint(1, 4)), (rng.randint(1, 4), rng.randint(1, 4))
        text = (f'Two piles hold {piles[0]} and {piles[1]} crates. You and a rival take turns, and you go first. '
                f'On your turn you remove {you[0]} from the first pile and {you[1]} from the second. '
                f'On the rival\'s turn they remove {rival[0]} from the first and {rival[1]} from the second. '
                'The game ends the moment either pile is empty. ')
        answer = turns_to_empty(piles, you, rival)
    return text + "How many turns are taken in total, counting both players' turns?", Fraction(answer), Fraction(0)


GENERATORS = {'draw_odds': draw_odds, 'hand_value': hand_value, 'invest_or_cash': invest_or_cash, 'race_timing': race_timing}


def make_form(seed, levels, items_per_family, exclude=()):
    """levels: {family: 1 | 2 | 3}. Returns unique items with string answers, ready to save as JSON.

    Pass the pilot form's questions as `exclude` so the frozen test form shares none of them.
    """
    items, used = [], {q.removesuffix(' ' + INSTRUCTION) for q in exclude}
    for family in FAMILIES:
        rng, seen, tries = random.Random(f'{seed}:{family}:{levels[family]}'), set(), 0
        while len(seen) < items_per_family:
            tries += 1
            if tries > 200 * items_per_family:
                raise ValueError(f'{family} level {levels[family]} cannot supply {items_per_family} more unique items')
            text, answer, tolerance = GENERATORS[family](rng, levels[family])
            if text in seen or text in used:
                continue
            seen.add(text)
            items.append({'id': f'{family}-{levels[family]}-{len(seen):03d}', 'family': family, 'level': levels[family],
                          'question': text + ' ' + INSTRUCTION, 'answer': str(answer), 'tolerance': str(tolerance)})
    return items


def parse_answer(reply, allow_percent=False):
    lines = re.findall(r'Answer:\s*([^\n]+)', reply or '')
    if not lines:
        return None
    text = lines[-1].strip().rstrip('.').replace(',', '').replace(' ', '')
    percent = allow_percent and text.endswith('%')
    text = text[:-1] if percent else text
    if not re.fullmatch(r'-?\d+(\.\d+)?(/[1-9]\d*)?', text) or ('/' in text and '.' in text):
        return None
    return Fraction(text) / (100 if percent else 1)


def grade(item, reply):
    """True when the reply's last 'Answer:' line is within the item's tolerance. Anything unparseable is wrong."""
    value = parse_answer(reply, allow_percent=item['family'] == 'draw_odds')
    return value is not None and abs(value - Fraction(item['answer'])) <= Fraction(item['tolerance'])
