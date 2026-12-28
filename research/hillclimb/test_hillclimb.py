import itertools
import random
import statistics
import sys
import unittest
from fractions import Fraction
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import advantages
import probes
import splits
import stats

PROTOCOL = splits.load_protocol()
SECRET = 'unit-test-root-secret-that-is-long-enough'


class Splits(unittest.TestCase):
    def setUp(self):
        self.split = splits.kingdom_split(PROTOCOL)
        self.held = set(PROTOCOL['cards']['held_out'])

    def test_sizes_and_no_leakage(self):
        sizes = PROTOCOL['kingdoms']
        seen = self.split['train'] + self.split['dev'] + self.split['test_seen']
        self.assertEqual([len(self.split[k]) for k in ('train', 'dev', 'test_seen', 'test_new')],
                         [sizes['train'], sizes['dev'], sizes['test_seen'], sizes['test_new']])
        fixed = tuple(PROTOCOL['fixed_kingdom'])
        self.assertEqual(len(set(seen)), 285)  # every 10-card kingdom from the 13 trained cards, minus the fixed one
        self.assertEqual(self.split['fixed'], [fixed])
        self.assertNotIn(fixed, seen + self.split['test_new'])
        self.assertFalse(any(self.held & set(k) for k in seen))
        self.assertTrue(all(self.held & set(k) for k in self.split['test_new']))
        self.assertTrue(all(len(k) == 10 and list(k) == sorted(k) for k in seen + self.split['test_new']))
        for card in self.held:
            self.assertGreaterEqual(sum(card in k for k in self.split['test_new']), 15)

    def test_split_is_deterministic(self):
        self.assertEqual(self.split, splits.kingdom_split(splits.load_protocol()))

    def test_bot_menu_cards_are_all_trained(self):
        # Scripted opponents must be able to follow their menus in training kingdoms.
        self.assertFalse(self.held & {'Smithy', 'Militia', 'Witch', 'Village', 'Market'})

    def test_deal_seeds(self):
        a, b = splits.deal_seed(SECRET, 'eval', 'test_seen', 0, 0), splits.deal_seed(SECRET, 'eval', 'test_seen', 0, 1)
        self.assertRegex(a, r'^[0-9a-f]{64}$')
        self.assertNotEqual(a, b)
        self.assertNotEqual(a, splits.deal_seed(SECRET + 'x', 'eval', 'test_seen', 0, 0))
        with self.assertRaises(ValueError):
            splits.deal_seed('short', 1)

    def test_eval_schedule_pairs_seats_on_one_deal(self):
        opponents = PROTOCOL['opponents']['test_seen'] + PROTOCOL['opponents']['test_held_out']
        games = splits.eval_schedule('test_seen', self.split['test_seen'], opponents, SECRET)
        self.assertEqual(len(games), 60 * 6 * 2)
        for block in {g['block'] for g in games}:
            mine = [g for g in games if g['block'] == block]
            self.assertEqual(len({g['seed'] for g in mine}), 1)
            self.assertEqual(sorted(g['model_first'] for g in mine), [False] * 6 + [True] * 6)

    def test_training_groups_share_context(self):
        groups = splits.training_groups(PROTOCOL, self.split, SECRET, 7301, 3)
        self.assertEqual((len(groups), len(groups[0])), (16, 4))
        train = {tuple(k) for k in self.split['train']}  # the main run trains on many kingdoms
        for group in groups:
            self.assertEqual(len({(tuple(g['kingdom']), g['seed'], g['opponent'], g['model_first']) for g in group}), 1)
            self.assertIn(tuple(group[0]['kingdom']), train)
            self.assertIn(group[0]['opponent'], PROTOCOL['opponents']['train'])  # step 3 is before self-play starts
        self.assertEqual(groups, splits.training_groups(PROTOCOL, self.split, SECRET, 7301, 3))
        self.assertNotEqual(groups, splits.training_groups(PROTOCOL, self.split, SECRET, 7301, 4))

    def test_varied_and_fixed_training(self):
        kingdoms = {tuple(g[0]['kingdom']) for step in range(5) for g in splits.training_groups(PROTOCOL, self.split, SECRET, 7301, step)}
        self.assertGreater(len(kingdoms), 30)
        self.assertTrue(kingdoms <= {tuple(k) for k in self.split['train']})
        fixed = {**PROTOCOL, 'training': {**PROTOCOL['training'], 'kingdoms': 'fixed'}}
        only = {tuple(g[0]['kingdom']) for step in range(5) for g in splits.training_groups(fixed, self.split, SECRET, 7301, step)}
        self.assertEqual(only, {tuple(PROTOCOL['fixed_kingdom'])})

    def test_familiar_panel_is_the_fixed_kingdom_on_new_deals(self):
        p = PROTOCOL['practice']
        games = splits.eval_schedule('familiar', self.split['fixed'], p['bots'], SECRET, deals_per_kingdom=p['familiar_deals'])
        self.assertEqual(len(games), 20 * 3 * 2)
        self.assertEqual(len({g['seed'] for g in games}), 20)
        self.assertEqual({tuple(g['kingdom']) for g in games}, {tuple(PROTOCOL['fixed_kingdom'])})
        practice = {splits.deal_seed(SECRET, 'train', 7301, step, g) for step in range(50) for g in range(16)}
        self.assertFalse(practice & {g['seed'] for g in games})

    def test_self_play_starts_on_schedule(self):
        own = PROTOCOL['training']['self_play']
        early = [g[0]['opponent'] for step in range(own['from_step']) for g in splits.training_groups(PROTOCOL, self.split, SECRET, 7301, step)]
        late = [g[0]['opponent'] for step in range(own['from_step'], 50) for g in splits.training_groups(PROTOCOL, self.split, SECRET, 7301, step)]
        self.assertNotIn('self', early)
        self.assertTrue(0.4 < late.count('self') / len(late) < 0.6)
        self.assertTrue(set(late) - {'self'} <= set(PROTOCOL['opponents']['train']))


class Advantages(unittest.TestCase):
    spec = PROTOCOL['reward']

    def test_reward(self):
        fast_win = advantages.reward({'points': 1.0, 'milestone_turn': 10}, self.spec)
        slow_win = advantages.reward({'points': 1.0, 'milestone_turn': 25}, self.spec)
        fast_loss = advantages.reward({'points': 0.0, 'milestone_turn': 10}, self.spec)
        self.assertAlmostEqual(fast_win, 1.25)
        self.assertAlmostEqual(slow_win, 1.0)
        self.assertAlmostEqual(advantages.reward({'points': 1.0, 'milestone_turn': 16}, self.spec), 1.15)
        self.assertAlmostEqual(advantages.reward({'points': 1.0, 'milestone_turn': 4}, self.spec), 1.25)  # capped
        self.assertAlmostEqual(advantages.reward({'points': 0.0, 'milestone_turn': None, 'invalid': 2}, self.spec), -0.1)
        self.assertGreater(slow_win, fast_loss)  # no fast loss ever outscores a win
        with self.assertRaises(ValueError):
            advantages.reward({'points': 0.7, 'milestone_turn': 12}, self.spec)

    def test_group_baseline_cancels_shared_luck(self):
        lucky, unlucky = [1.2, 1.0, 1.2, 1.0], [0.2, 0.0, 0.2, 0.0]  # same spread, different deals
        a = advantages.group_advantages([lucky, unlucky])
        for x, y in zip(a[0], a[1]):
            self.assertAlmostEqual(x, y)
        self.assertAlmostEqual(sum(a[0]), 0)
        self.assertAlmostEqual(statistics.pstdev([x for g in a for x in g]), 1)

    def test_all_ties_teach_nothing(self):
        self.assertEqual(advantages.group_advantages([[1, 1], [0, 0]]), [[0.0, 0.0], [0.0, 0.0]])
        with self.assertRaises(ValueError):
            advantages.group_advantages([[1.0]])

    def test_shuffled_control_keeps_rewards_but_breaks_the_link(self):
        groups = [[float(i + 4 * g) for i in range(4)] for g in range(16)]
        mixed = advantages.shuffled(groups, 5)
        self.assertEqual(sorted(x for g in mixed for x in g), sorted(x for g in groups for x in g))
        self.assertEqual([len(g) for g in mixed], [4] * 16)
        self.assertNotEqual(mixed, groups)
        self.assertEqual(mixed, advantages.shuffled(groups, 5))

    def test_rl_row_only_reinforces_the_reply(self):
        row = advantages.rl_row([1, 2, 3], [7, 8], [-0.5, -0.25], 2.0)
        self.assertEqual(row['model_input'], [1, 2, 3, 7])
        self.assertEqual(row['target_tokens'], [2, 3, 7, 8])
        self.assertEqual(row['logprobs'], [0.0, 0.0, -0.5, -0.25])
        self.assertEqual(row['advantages'], [0.0, 0.0, 2.0, 2.0])
        self.assertEqual(set(row), {'model_input', 'target_tokens', 'logprobs', 'advantages'})
        with self.assertRaises(ValueError):
            advantages.rl_row([1], [7, 8], [-0.5], 1.0)

    def test_batch_rows(self):
        decision = {'prompt_tokens': [1, 2], 'output_tokens': [3], 'output_logprobs': [-1.0]}
        groups = [[{'decisions': [decision, decision]}, {'decisions': [decision]}]]
        rows = advantages.batch_rows(groups, [[1.0, 0.0]])
        self.assertEqual(len(rows), 3)
        self.assertEqual([r['advantages'][-1] for r in rows], [1.0, 1.0, -1.0])
        control = advantages.batch_rows(groups, [[1.0, 0.0]], control_seed=1)
        self.assertEqual(sorted(abs(r['advantages'][-1]) for r in control), [1.0, 1.0, 1.0])


    def test_forecasts_reward_the_better_estimate(self):
        scores = [{'coins': 1.0, 'win': 1.0}, {'coins': 0.0, 'win': 0.0}, None, {'coins': None, 'win': 0.5}]
        bonus = advantages.forecast_advantages(scores)
        self.assertGreater(bonus[0], 0)
        self.assertLess(bonus[1], 0)
        self.assertEqual(bonus[2], 0.0)
        self.assertAlmostEqual(bonus[3], 0.0)
        self.assertAlmostEqual(bonus[0], -bonus[1])
        self.assertEqual(advantages.forecast_advantages([None, None]), [0.0, 0.0])
        self.assertEqual(sorted(advantages.forecast_advantages(scores, control_seed=3)), sorted(bonus))
        decision = lambda score: {'prompt_tokens': [1, 2], 'output_tokens': [3], 'output_logprobs': [-1.0], 'forecast_score': score}
        groups = [[{'decisions': [decision({'coins': 1.0, 'win': 1.0}), decision({'coins': 0.0, 'win': 0.0})]}, {'decisions': [decision(None)]}]]
        rows = advantages.batch_rows_with_forecasts(groups, [[1.0, 0.0]], weight=0.5)
        self.assertEqual([r['advantages'][-1] for r in rows], [1.5, 0.5, -1.0])  # same game, the truer forecast earns more
        plain = advantages.batch_rows(groups, [[1.0, 0.0]])
        self.assertEqual([r['advantages'][-1] for r in plain], [1.0, 1.0, -1.0])

    def test_one_move_tasks_use_the_same_group_scoring(self):
        # A position sampled four times is one group: right answers score above the group's average.
        d = {'prompt_tokens': [1, 2], 'output_tokens': [3], 'output_logprobs': [-1.0]}
        rows = advantages.batch_rows([[{'decisions': [d]}] * 4], [[1, 0, 0, 1]])
        self.assertEqual([r['advantages'][-1] for r in rows], [1.0, -1.0, -1.0, 1.0])
        self.assertEqual(advantages.batch_rows([[{'decisions': [d]}] * 4], [[1, 1, 1, 1]])[0]['advantages'][-1], 0.0)


class Probes(unittest.TestCase):
    def test_forms_are_unique_reproducible_and_sized(self):
        levels = {f: 2 for f in probes.FAMILIES}
        form = probes.make_form(101, levels, 100)
        self.assertEqual(len(form), 400)
        self.assertEqual(len({i['question'] for i in form}), 400)
        self.assertEqual(len({i['id'] for i in form}), 400)
        self.assertEqual(form, probes.make_form(101, levels, 100))
        with self.assertRaises(ValueError):  # a level that runs out of questions fails loudly
            probes.make_form(1, {f: 1 for f in probes.FAMILIES}, 5000)
        fresh = probes.make_form(20261201, levels, 100, exclude=[i['question'] for i in form])
        self.assertEqual(len(fresh), 400)
        self.assertFalse({i['question'] for i in form} & {i['question'] for i in fresh})
        for level in (1, 2, 3):  # every level has room for a pilot form plus a disjoint test form
            pilot = probes.make_form(101, {f: level for f in probes.FAMILIES}, 100)
            self.assertEqual(len(probes.make_form(7, {f: level for f in probes.FAMILIES}, 100, exclude=[i['question'] for i in pilot])), 400)

    def test_draw_odds_matches_enumeration(self):
        rng = random.Random(1)
        for level in (1, 2):
            for _ in range(40):
                text, p, _ = probes.draw_odds(rng, level)
                red, blue, draw, need = map(int, __import__('re').findall(r'\d+', text)[:4])
                hands = list(itertools.combinations(['r'] * red + ['b'] * blue, draw))
                self.assertEqual(p, Fraction(sum(h.count('r') >= need for h in hands), len(hands)), text)
                self.assertTrue(0 < p < 1)

    def test_exactly_and_at_least_differ(self):
        self.assertEqual(probes.at_least(10, 4, 3, 1) - probes.at_least(10, 4, 3, 2), Fraction(4 * 15, 120))

    def test_hand_value_matches_enumeration(self):
        rng = random.Random(2)
        for level in (1, 2, 3):
            for _ in range(12 if level < 3 else 4):
                text, expected, _ = probes.hand_value(rng, level)
                n = list(map(int, __import__('re').findall(r'\d+', text)))
                if level == 1:
                    deck, (hand,) = [0] * n[0] + [1] * n[2] + [2] * n[4], n[6:7]
                    star = need = bonus = 0
                else:
                    deck = [0] * n[0] + [1] * n[2] + [2] * n[4] + [3] * n[6]
                    star, need, bonus, hand = n[8], n[10], n[11], n[12]
                    deck += ['*'] * star
                total = count = 0
                for cards in itertools.combinations(deck, hand):
                    total += sum(c for c in cards if c != '*') + (bonus if need and cards.count('*') >= need else 0)
                    count += 1
                self.assertEqual(expected, Fraction(total, count), text)

    def test_invest_matches_brute_force(self):
        def brute(rounds, income, price, gain, step_up):
            best = 0
            for plan in itertools.product([False, True], repeat=rounds):
                coins, machines, cost = 0, 0, price
                for buy in plan:
                    coins += income + gain * machines
                    if buy and coins >= cost:
                        coins, machines, cost = coins - cost, machines + 1, cost + step_up
                best = max(best, coins)
            return best
        rng = random.Random(3)
        for _ in range(60):
            args = (rng.randint(3, 9), rng.randint(2, 6), rng.randint(3, 12), rng.randint(1, 4), rng.randint(0, 2))
            self.assertEqual(probes.best_total(*args), brute(*args), args)
        self.assertEqual(probes.best_total(3, 2, 3, 1, 0), 6)   # a machine never pays back in three rounds
        self.assertEqual(probes.best_total(8, 3, 3, 2, 0), 60)  # buy in rounds 1 to 6, then hold: beats 24 for never buying

    def test_race_timing(self):
        self.assertEqual(probes.turns_to_empty((10,), (3,), (2,)), 4)             # 3, 2, 3, 2
        self.assertEqual(probes.turns_to_empty((10,), (3,), (2,), (2, (6,))), 3)  # 3, 2, then 6
        self.assertEqual(probes.turns_to_empty((9, 4), (1, 1), (1, 1)), 4)        # second pile empties first
        rng = random.Random(4)
        for _ in range(50):
            pile, a, b = rng.randint(5, 60), rng.randint(1, 4), rng.randint(1, 4)
            turns = probes.turns_to_empty((pile,), (a,), (b,))
            removed = lambda t: a * ((t + 1) // 2) + b * (t // 2)
            self.assertTrue(removed(turns) >= pile > removed(turns - 1))

    def test_every_family_and_level_generates(self):
        for level in (1, 2, 3):
            for item in probes.make_form(9, {f: level for f in probes.FAMILIES}, 25):
                self.assertTrue(item['question'].endswith(probes.INSTRUCTION))
                self.assertTrue(probes.grade(item, 'thinking...\nAnswer: ' + item['answer']))

    def test_grading(self):
        odds = {'family': 'draw_odds', 'answer': '3/8', 'tolerance': '1/200'}
        coins = {'family': 'invest_or_cash', 'answer': '54', 'tolerance': '0'}
        for reply in ('Answer: 3/8', 'so...\nAnswer: 0.375.', 'Answer: 0.38', 'Answer: 37.5%', 'Answer: 1/2\nAnswer: 6/16'):
            self.assertTrue(probes.grade(odds, reply), reply)
        for reply in ('Answer: 0.39', 'Answer: 5/8', '3/8', 'Answer: about a third', '', None, 'Answer: 3/0'):
            self.assertFalse(probes.grade(odds, reply), reply)
        self.assertTrue(probes.grade(coins, 'Answer: 54'))
        for reply in ('Answer: 54%', 'Answer: 55', 'Answer: 54 coins'):
            self.assertFalse(probes.grade(coins, reply), reply)


class Stats(unittest.TestCase):
    def test_unit_means_and_pairing(self):
        rows = [{'block': 'a', 'points': 1}, {'block': 'a', 'points': 0}, {'block': 'b', 'points': 1}]
        self.assertEqual(stats.unit_means(rows), {'a': 0.5, 'b': 1})
        self.assertEqual(stats.paired_differences({'a': 0.5, 'b': 1}, {'b': 0.5, 'a': 0.5}), [0.0, 0.5])
        with self.assertRaises(ValueError):
            stats.paired_differences({'a': 1}, {'b': 1})

    def test_bootstrap_interval(self):
        rng = random.Random(0)
        real = [0.1 + rng.gauss(0, 0.2) for _ in range(60)]
        ci = stats.bootstrap_ci(real, resamples=4000)
        self.assertTrue(ci['low'] < 0.1 < ci['high'] and ci['low'] > 0)
        null = [rng.gauss(0, 0.2) for _ in range(60)]
        ci = stats.bootstrap_ci(null, resamples=4000)
        self.assertTrue(ci['low'] < 0 < ci['high'])
        self.assertTrue(stats.beats({i: 1.0 + i % 2 for i in range(20)}, {i: 0.5 for i in range(20)}, resamples=500))
        self.assertFalse(stats.beats({i: (-1) ** i for i in range(20)}, {i: 0.0 for i in range(20)}, resamples=500))

    def test_minimum_detectable_effect(self):
        self.assertAlmostEqual(stats.minimum_detectable_effect(0.2, 60), 2.8 * 0.2 / 60 ** 0.5)
        self.assertLess(stats.minimum_detectable_effect(0.2, 60, correlation=0.8), stats.minimum_detectable_effect(0.2, 60))

    def test_dose_response_and_claims(self):
        d = stats.dose_response([0.2, 0.3, 0.4, 0.5], [0.40, 0.45, 0.50, 0.55])
        self.assertAlmostEqual(d['slope'], 0.5)
        self.assertAlmostEqual(d['correlation'], 1.0)
        self.assertEqual(stats.dose_response([0.2, 0.3, 0.4], [0.5, 0.5, 0.5])['correlation'], 0.0)
        self.assertEqual(stats.highest_claim([('gate', True), ('shifted', False), ('reasoning', True)]), 'gate')
        self.assertIsNone(stats.highest_claim([('gate', False), ('shifted', True)]))

    def test_costs_follow_the_price_table(self):
        self.assertEqual(stats.game_cost(PROTOCOL, 'thinkingmachines/Inkling-2-Mini:peft:65536:free', True), 0)
        big = stats.game_cost(PROTOCOL, 'Qwen/Qwen3.8-27B', True)
        self.assertAlmostEqual(big, (19000 * 0.6975 + 3420 * 5.595 + 22420 * 4.103) / 1e6)
        small = stats.study_cost(PROTOCOL, 'thinkingmachines/Inkling-2-Mini')
        self.assertEqual(small['games_per_rl_arm'], 3200)
        self.assertLess(small['training_game_usd'] * 5, big)

    def test_study_model_is_free_and_paid_spend_is_zero(self):
        self.assertTrue(PROTOCOL['models']['study'].endswith(':free'))
        self.assertEqual(PROTOCOL['budget']['paid_token_cap_usd'], 0)
        self.assertEqual(stats.study_cost(PROTOCOL, PROTOCOL['models']['study'])['two_rl_arms_usd'], 0)

    def test_presets_and_run_time(self):
        standard, lean = splits.apply_preset(PROTOCOL, 'standard'), splits.apply_preset(PROTOCOL, 'lean')
        self.assertEqual(stats.study_games(standard), {'rl_arm': 3200, 'evaluation': 12000})
        self.assertEqual(stats.study_games(lean), {'rl_arm': 1920, 'evaluation': 3840 + 640 + 768})
        self.assertEqual(PROTOCOL['training']['max_steps'], 50)  # merging never changes the source protocol
        self.assertEqual(lean['reward'], PROTOCOL['reward'])
        self.assertEqual(lean['training']['games_per_group'], 4)
        with self.assertRaises(ValueError):
            splits.apply_preset(PROTOCOL, 'rule')
        self.assertAlmostEqual(stats.runner_hours(standard, 6, 3), (2 * 3200 * 6 + 12000 * 3) / 3600)
        self.assertEqual(stats.choose_preset(PROTOCOL, 6, 3), 'standard')
        self.assertEqual(stats.choose_preset(PROTOCOL, 12, 6), 'lean')
        self.assertIsNone(stats.choose_preset(PROTOCOL, 60, 30))

    def test_lean_panels_are_subsets_of_the_frozen_split(self):
        lean, split = splits.apply_preset(PROTOCOL, 'lean'), splits.kingdom_split(PROTOCOL)
        n = lean['evaluation']['blocks_per_panel']
        opponents = lean['opponents']['test_seen'] + lean['opponents']['test_held_out']
        games = splits.eval_schedule('test_new', split['test_new'][:n], opponents, SECRET)
        self.assertEqual(len(games), 40 * 4 * 2)
        self.assertTrue(set(lean['opponents']['test_held_out']).isdisjoint(lean['opponents']['train']))


if __name__ == '__main__':
    unittest.main()
