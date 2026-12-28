import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import notes_schedule
import pair_report
import quick_report
import retention
import splits

PROTOCOL = splits.load_protocol()
SECRET = 'unit-test-root-secret-that-is-long-enough'
PRACTICE = PROTOCOL['practice']
LAST = f"n{max(PRACTICE['notes_snapshots'])}"


class Schedule(unittest.TestCase):
    def setUp(self):
        self.schedule = notes_schedule.build(PROTOCOL, SECRET)
        self.fixed = PROTOCOL['fixed_kingdom']

    def test_practice_games_per_lineage_on_the_fixed_kingdom(self):
        practice, n = self.schedule['practice'], PRACTICE['notes_games']
        self.assertEqual((PRACTICE['notes_lineages'], n, PRACTICE['notes_snapshots']), (10, 25, [0, 25]))
        self.assertEqual(sorted(practice, key=int), [str(i) for i in range(PRACTICE['notes_lineages'])])
        for games in practice.values():
            self.assertEqual(len(games), n)
            self.assertTrue(all(g['kingdom'] == self.fixed for g in games))
            first = sum(g['model_first'] for g in games)
            self.assertLessEqual(abs(first - (n - first)), 1)
            counts = [sum(g['opponent'] == b for g in games) for b in PRACTICE['bots']]
            self.assertEqual(sum(counts), n)
            self.assertLessEqual(max(counts) - min(counts), 1)
        self.assertNotEqual([g['opponent'] for g in practice['0']], [g['opponent'] for g in practice['1']])

    def test_panels_and_no_shared_deals(self):
        tests = self.schedule['tests']
        self.assertEqual({k: len(v) for k, v in tests.items()}, {'familiar': 120, 'new_combos': 120, 'new_cards': 120})
        self.assertTrue(all(g['kingdom'] == self.fixed for g in tests['familiar']))
        held = set(PROTOCOL['cards']['held_out'])
        for g in tests['new_combos']:
            self.assertNotEqual(g['kingdom'], self.fixed)
            self.assertFalse(held & set(g['kingdom']))
        self.assertTrue(all(held & set(g['kingdom']) for g in tests['new_cards']))
        everything = [g for games in self.schedule['practice'].values() for g in games] + [g for games in tests.values() for g in games]
        self.assertEqual(len({g['id'] for g in everything}), len(everything))
        practice_seeds = {g['seed'] for games in self.schedule['practice'].values() for g in games}
        test_seeds = {g['seed'] for games in tests.values() for g in games}
        self.assertEqual(len(practice_seeds), PRACTICE['notes_lineages'] * PRACTICE['notes_games'])
        self.assertFalse(practice_seeds & test_seeds)
        for panel in tests.values():  # every block is one deal played from both seats against every bot
            for block in {g['block'] for g in panel}:
                mine = [g for g in panel if g['block'] == block]
                self.assertEqual((len(mine), len({g['seed'] for g in mine})), (6, 1))

    def test_practice_opponents_and_paired_opponents_in_every_notes_panel(self):
        bots = {'paper_big_money', 'paper_big_smithy', 'paper_big_militia'}
        for games in self.schedule['practice'].values():
            self.assertEqual({g['opponent'] for g in games}, bots)
        for games in self.schedule['tests'].values():
            for block in {g['block'] for g in games}:
                seats = [(g['opponent'], g['model_first']) for g in games if g['block'] == block]
                self.assertCountEqual(seats, [(bot, first) for bot in bots for first in (True, False)])

    def test_needs_a_real_secret_and_is_deterministic(self):
        with self.assertRaises(ValueError):
            notes_schedule.build(PROTOCOL, '')
        self.assertEqual(self.schedule, notes_schedule.build(PROTOCOL, SECRET))
        self.assertNotEqual(self.schedule['tests']['familiar'][0]['seed'], notes_schedule.build(PROTOCOL, SECRET + 'x')['tests']['familiar'][0]['seed'])


class Positions(unittest.TestCase):
    def test_position_games_keep_train_and_test_kingdoms_apart(self):
        schedule = notes_schedule.positions(PROTOCOL, SECRET)
        t = PROTOCOL['training']['position_tasks']
        self.assertEqual((len(schedule['train']), len(schedule['test'])), (t['train_games'], t['test_games']))
        train = {tuple(g['kingdom']) for g in schedule['train']}
        test = {tuple(g['kingdom']) for g in schedule['test']}
        self.assertFalse(train & test)
        self.assertNotIn(tuple(PROTOCOL['fixed_kingdom']), train | test)
        split = splits.kingdom_split(PROTOCOL)
        self.assertTrue(train <= set(split['train']))
        games = schedule['train'] + schedule['test']
        self.assertEqual(len({g['seed'] for g in games}), len(games))
        self.assertTrue(all(len(g['profiles']) == 2 and g['first'] in (0, 1) for g in games))
        self.assertEqual(schedule, notes_schedule.positions(PROTOCOL, SECRET))


def rows(gains, lineages=(0, 1, 2), unfinished=0, scores=False):
    """Synthetic study: fresh 0.25 everywhere, n0 0.30, and the last notebook = n0 + gains[panel], with block-level luck shared by all arms.

    With scores=True each game also carries final scores and turn counts: 20 own turns, and 20 points fresh and before practice, 30 after.
    """
    out = []
    for panel in retention.PANELS:
        for b in range(20):
            luck = (b % 5 - 2) * 0.05
            def add(condition, lineage, value):
                out.append({'condition': condition, 'lineage': lineage, 'panel': panel, 'block': f'{panel}:{b}:0', 'points': value + luck,
                            'forfeit': False, 'status': 'completed', 'opponent': 'paper_big_money', 'milestone_turn': 12 + b % 3,
                            'invalid': 0, 'decisions': 18})
                if scores:
                    out[-1].update(vp_own=30 if condition == LAST else 20, turns_own=20, vp_opponent=40, turns_opponent=20)
            add('empty', None, 0.25)
            for lineage in lineages:
                add('n0', lineage, 0.30)
                add(LAST, lineage, 0.30 + gains[panel] + (lineage - 1) * 0.02)
    for i in range(unfinished):
        out.append({**out[0], 'status': 'engine_error', 'points': None, 'block': f'broken:{i}'})
    return out


class Retention(unittest.TestCase):
    def test_gain_and_carry_over(self):
        report = retention.analyze(rows({'familiar': 0.2, 'new_combos': 0.1, 'new_cards': 0.0}), PROTOCOL, resamples=500)
        effects = report['effects']
        self.assertAlmostEqual(effects['familiar']['experience']['mean'], 0.2)
        self.assertAlmostEqual(effects['new_combos']['experience']['mean'], 0.1)
        self.assertAlmostEqual(effects['familiar']['notes_total']['mean'], 0.25)
        self.assertAlmostEqual(report['retention']['new_combos']['ratio'], 0.5)
        self.assertAlmostEqual(report['retention']['new_cards']['ratio'], 0.0)
        self.assertAlmostEqual(effects['familiar']['by_lineage']['2']['mean'], 0.22)
        self.assertEqual(effects['familiar']['experience']['units'], 20)
        self.assertAlmostEqual(report['fresh_by_bot']['familiar']['paper_big_money'], 0.25)
        self.assertEqual(report['fresh_speed']['share_reaching_milestone'], 1.0)
        self.assertIn('50%', retention.summarize(report))

    def test_notebook_is_a_unit_too(self):
        report = retention.analyze(rows({'familiar': 0.2, 'new_combos': 0.1, 'new_cards': 0.0}), PROTOCOL, resamples=200)
        familiar, new_cards = report['across_notebooks']['familiar'], report['across_notebooks']['new_cards']
        self.assertAlmostEqual(familiar['mean'], 0.2)
        self.assertEqual((familiar['units'], familiar['gained']), (3, 3))
        self.assertAlmostEqual(familiar['high'] - familiar['mean'], 4.303 * 0.02 / 3 ** 0.5, places=4)  # t interval over three notebooks
        self.assertEqual(new_cards['gained'], 1)  # gains of -0.02, 0 and +0.02
        self.assertTrue(new_cards['low'] < 0 < new_cards['high'])
        self.assertIn('3 of 3 notebooks gained', retention.summarize(report))
        self.assertIsNone(report['per_turn'])  # these rows carry no scores or turn counts

    def test_points_per_turn_is_a_second_measure(self):
        report = retention.analyze(rows({'familiar': 0.2, 'new_combos': 0.1, 'new_cards': 0.0}, scores=True), PROTOCOL, resamples=200)
        turn = report['per_turn']['new_cards']
        self.assertAlmostEqual(turn['fresh'], 1.0)
        self.assertAlmostEqual(turn['fresh_opponent'], 2.0)
        self.assertAlmostEqual(turn['experience']['mean'], 0.5)
        self.assertAlmostEqual(turn['across_notebooks']['mean'], 0.5)
        self.assertEqual(retention.per_turn({'forfeit': True, 'vp_own': 30, 'turns_own': 20}), 0.0)
        self.assertIn('victory points per own turn', retention.summarize(report))

    def test_new_kingdoms_regroup_by_cards_never_practiced(self):
        counts = retention.new_card_counts(PROTOCOL)
        self.assertEqual(len(counts), 2 * PRACTICE['new_blocks_per_panel'])
        self.assertTrue(all(1 <= counts[f'new_combos:{k}'] <= 3 for k in range(20)))  # the 13-card pool adds three cards
        self.assertTrue(all(1 <= counts[f'new_cards:{k}'] <= 6 for k in range(20)))
        report = retention.analyze(rows({'familiar': 0.2, 'new_combos': 0.1, 'new_cards': 0.0}), PROTOCOL, resamples=200)
        groups = report['by_new_cards']
        self.assertEqual(sum(g['kingdoms'] for g in groups.values()), 40)
        self.assertEqual(set(groups), {str(c) for c in counts.values()})
        self.assertTrue(all(-0.01 <= g['gain'] <= 0.11 for g in groups.values()))
        self.assertIn('never showed', retention.summarize(report))

    def test_no_learning_means_nothing_to_retain(self):
        report = retention.analyze(rows({'familiar': 0.0, 'new_combos': 0.1, 'new_cards': 0.0}), PROTOCOL, resamples=500)
        self.assertEqual(report['retention'], {'new_combos': None, 'new_cards': None})
        self.assertIn('nothing to retain', retention.summarize(report))

    def test_forfeits_lose_and_unfinished_games_are_left_out(self):
        self.assertEqual(retention.score({'forfeit': True, 'points': 1}), 0.0)
        self.assertEqual(retention.score({'forfeit': False, 'points': 0.5}), 0.5)
        report = retention.analyze(rows({'familiar': 0.2, 'new_combos': 0.1, 'new_cards': 0.0}, unfinished=3), PROTOCOL, resamples=200)
        self.assertEqual(report['unfinished'], 3)
        self.assertAlmostEqual(report['effects']['familiar']['experience']['mean'], 0.2)

    def test_retries_and_legacy_rates(self):
        row = rows(dict.fromkeys(retention.PANELS, 0))[0]
        self.assertIsNone(retention.analyze([row], PROTOCOL)['invalid_reply_rate'])
        row.update(decisions=10, retried_decisions=3, invalid=1)
        report = retention.analyze([row], PROTOCOL)
        self.assertAlmostEqual(report['invalid_reply_rate'], 4 / 13)
        self.assertEqual(report['fallback_decisions'], 1)
        self.assertIn('30.8%', retention.summarize(report))

    def test_partial_runs_report_only_what_exists(self):
        fresh_only = [r for r in rows({'familiar': 0.2, 'new_combos': 0.1, 'new_cards': 0.0}) if r['condition'] == 'empty']
        report = retention.analyze(fresh_only, PROTOCOL, resamples=200)
        self.assertIsNone(report['effects']['familiar']['experience'])
        self.assertEqual(list(report['curve']), ['empty'])
        self.assertIn('not run yet', retention.summarize(report))


def pair_row(condition, pair, opponent, block, points, vp=20, **extra):
    return {'condition': condition, 'lineage': pair, 'opponent': opponent, 'block': f'familiar:0:{block}', 'panel': 'familiar',
            'status': 'completed', 'forfeit': False, 'points': points, 'vp_own': vp, 'turns_own': 20, 'vp_opponent': 30,
            'turns_opponent': 20, 'decisions': 20, 'retried_decisions': 0, 'invalid': 0, **extra}


class PairReport(unittest.TestCase):
    def rows(self, after_model, after_bots):
        rows = [pair_row('empty', None, 'model', b, b % 2) for b in range(4)]
        rows += [pair_row('empty', None, bot, b, 0, vp=10) for bot in PRACTICE['bots'] for b in range(2)]
        for pair in range(3):
            for b in range(4):
                rows.append(pair_row('n0', pair, 'model', b, b % 2))
                rows.append(pair_row(pair_report_last(), pair, 'model', b, 1 if b < after_model[pair] else 0))
            for bot in PRACTICE['bots']:
                rows.append(pair_row('n0', pair, bot, 0, 0, vp=10))
                rows.append(pair_row(pair_report_last(), pair, bot, 0, after_bots[pair], vp=30))
        return rows

    def test_gain_is_measured_against_each_kind_of_opponent_with_the_notebook_as_the_unit(self):
        practice = [{'pair': 0, 'agent': side, 'game': g, 'status': 'completed', 'points': points}
                    for g, a in enumerate([1, 0, 0.5], 1) for side, points in (('a', a), ('b', 1 - a))]
        report = pair_report.analyze(self.rows([4, 3, 2], [1, 0, 0]), practice, PROTOCOL)
        model, bots = report['match_points']['model'], report['match_points']['bots']
        self.assertEqual((model['benchmark'], model['benchmark_games'], bots['benchmark']), (0.5, 4, 0.0))
        self.assertEqual(model['by_pair'], {'0': {'before': 0.5, 'after': 1.0}, '1': {'before': 0.5, 'after': 0.75}, '2': {'before': 0.5, 'after': 0.5}})
        self.assertAlmostEqual(model['gain']['mean'], 0.25)
        self.assertEqual((model['gain']['units'], model['gain']['gained'], model['beat_benchmark']), (3, 2, 2))
        self.assertAlmostEqual(bots['gain']['mean'], 1 / 3)
        self.assertEqual((bots['gain']['gained'], bots['beat_benchmark']), (1, 1))
        self.assertAlmostEqual(report['per_turn_against_bots']['gain']['mean'], 1.0)   # 30 against 10 points over 20 turns
        self.assertEqual(report['practice_record'], {'0': {'won': 1, 'lost': 1, 'tied': 1}})
        text = pair_report.summarize(report)
        self.assertIn('2 of 3 notebooks gained', text)
        self.assertIn('Pair 0: against a copy 0.50 to 1.00; against the bots 0.00 to 1.00; practice won 1, lost 1, tied 1', text)

    def test_a_run_in_progress_reports_only_what_exists(self):
        rows = [r for r in self.rows([4, 3, 2], [1, 0, 0]) if r['condition'] != pair_report_last()]
        rows.append(pair_row('n0', 0, 'model', 9, None, status='max_turns'))
        report = pair_report.analyze(rows, [], PROTOCOL)
        self.assertEqual((report['games'], report['unfinished']), (len(rows), 1))
        self.assertIsNone(report['match_points']['model']['gain'])
        self.assertEqual(report['match_points']['model']['before']['units'], 3)
        self.assertIn('not run yet', pair_report.summarize(report))
        self.assertIn('not run yet', pair_report.summarize(pair_report.analyze([], [], PROTOCOL)))

    def test_pair_tests_fit_inside_the_practice_kingdom_panel(self):
        sizes, schedule = PRACTICE['pairs'], notes_schedule.build(PROTOCOL, SECRET)
        blocks = {g['block'] for g in schedule['tests']['familiar']}
        self.assertLessEqual(max(sizes['bot_test_blocks'], sizes['model_test_blocks'], sizes['expert_bot_test_blocks']), len(blocks))

    def test_pairs_that_play_on_get_new_deals_and_keep_the_first_games(self):
        schedule, n, longer = notes_schedule.build(PROTOCOL, SECRET), PRACTICE['notes_games'], PRACTICE['pairs']['longer_games']
        more = schedule['practice_more']
        self.assertEqual(sorted(more, key=int), sorted(schedule['practice'], key=int))
        for lineage, games in more.items():
            self.assertEqual([g['id'] for g in games], [f'practice:{lineage}:{i}' for i in range(n, longer)])
            first = sum(g['model_first'] for g in games)
            self.assertLessEqual(abs(first - (len(games) - first)), 1)
        seeds = [g['seed'] for name in ('practice', 'practice_more') for games in schedule[name].values() for g in games]
        tests = {g['seed'] for games in schedule['tests'].values() for g in games}
        self.assertEqual(len(set(seeds)), PRACTICE['notes_lineages'] * longer)
        self.assertFalse(set(seeds) & tests)

    def test_a_study_that_played_on_reports_both_notebook_ages(self):
        rows = self.rows([4, 3, 2], [1, 0, 0])
        later = f"n{PRACTICE['pairs']['longer_games']}"
        for pair in range(3):
            rows += [pair_row(later, pair, 'model', b, 1) for b in range(4)]
            rows += [pair_row(later, pair, bot, 0, 1, vp=30) for bot in PRACTICE['bots']]
        report = pair_report.analyze(rows, [], PROTOCOL)
        self.assertEqual(report['practice_games'], PRACTICE['pairs']['longer_games'])
        self.assertAlmostEqual(report['match_points']['model']['gain']['mean'], 0.5)          # 1.00 against 0.50 before practice
        earlier = report['earlier'][str(PRACTICE['notes_games'])]
        self.assertAlmostEqual(earlier['model']['after']['mean'], 0.75)
        self.assertAlmostEqual(earlier['model']['change_since']['mean'], 0.25)
        self.assertEqual(earlier['bots']['change_since']['gained'], 2)
        text = pair_report.summarize(report)
        self.assertIn(f"change from {PRACTICE['notes_games']} to {PRACTICE['pairs']['longer_games']} games", text)
        self.assertEqual(pair_report.analyze(self.rows([4, 3, 2], [1, 0, 0]), [], PROTOCOL)['earlier'], {})

    def test_the_expert_notebook_is_scored_over_deals_beside_the_benchmark(self):
        rows = [pair_row('empty', None, bot, b, 0, vp=10) for bot in PRACTICE['bots'] for b in range(4)]
        rows += [pair_row('expert', None, bot, b, 1 if bot == PRACTICE['bots'][0] else b % 2) for bot in PRACTICE['bots'] for b in range(4)]
        rows += [pair_row(condition, None, 'model', b, value) for condition, value in (('empty', 0.5), ('expert', 1)) for b in range(4)]
        report = pair_report.analyze(rows, [], PROTOCOL)
        bots = report['expert']['bots']
        self.assertAlmostEqual(bots['mean'], 2 / 3)
        self.assertEqual((bots['games'], bots['units'], bots['by_bot'][PRACTICE['bots'][0]]), (12, 4, 1.0))
        self.assertEqual(report['expert']['model']['mean'], 1.0)
        text = pair_report.summarize(report)
        self.assertTrue(text.startswith('# Expert notebook results'))
        self.assertIn('over 12 games', text)
        self.assertNotIn('Gain from practice', text)

    def test_the_expert_notebook_fits_the_notebook_limits(self):
        text = (Path(__file__).resolve().parents[2] / PRACTICE['pairs']['expert_notebook']).read_text().strip()
        self.assertLessEqual(len(text.split()), PRACTICE['notebook_max_words'])
        self.assertLessEqual(len(text), PRACTICE['notebook_max_chars'])


def pair_report_last():
    return f"n{PRACTICE['notes_games']}"


class QuickReport(unittest.TestCase):
    def replay_rows(self):
        # Three pairs, two bot games each. Practice notebooks win 0, 0 and 1 of 2; the rewrites are given per arm.
        wins = {pair_report_last(): [0, 0, 1], 'replay-same': [0, 1, 1], 'replay-coins': [2, 2, 1]}
        rows = []
        for condition, per_pair in wins.items():
            for pair, won in enumerate(per_pair):
                for game in range(2):
                    rows.append(pair_row(condition, pair, 'paper_big_money', game, 1 if game < won else 0, id=f'familiar:0:{game}:paper_big_money:first'))
        # Games of the replayed study that the rewrites did not play stay out of the comparison.
        rows.append(pair_row(pair_report_last(), 0, 'model', 0, 1, id='familiar:0:0:model:first'))
        rows.append(pair_row(pair_report_last(), 0, 'paper_big_money', 9, 1, id='familiar:0:9:paper_big_money:first'))
        return rows

    def test_each_rewrite_is_compared_with_the_practice_notebook_and_the_control(self):
        report = quick_report.analyze(self.replay_rows(), [{'arm': 'small', 'failed': 'provider_404', 'left': 0}],
                                      {'requests': 5, 'usd': 0.02, 'cap_usd': 3})
        done = report['replay']
        self.assertEqual((report['games'], done['games_per_notebook'], list(done['arms'])), (12, 2, ['same', 'coins']))
        self.assertAlmostEqual(done['practice_notebook']['mean'], 1 / 6)
        self.assertEqual(done['arms']['coins']['by_pair'], {'0': 1.0, '1': 1.0, '2': 0.5})
        self.assertAlmostEqual(done['arms']['coins']['against_practice_notebook']['mean'], 2 / 3)
        self.assertEqual(done['arms']['coins']['against_practice_notebook']['higher'], 2)
        self.assertAlmostEqual(done['arms']['coins']['against_same']['mean'], 0.5)
        self.assertIsNone(done['arms']['same']['against_same'])
        self.assertEqual(report['stopped_arms'], {'small': 'provider_404'})
        text = quick_report.summarize(report)
        for phrase in ('Rewritten, with the by-coin comparison: 0.833', 'The small arm stopped', '$0.02 of a $3.00 cap', 'Pair 2: practice 0.50, same 0.50, coins 0.50'):
            self.assertIn(phrase, text)
        self.assertNotIn('not written for', text)

    def test_the_expert_notebook_on_new_kingdoms_is_scored_over_kingdoms(self):
        rows = []
        for panel, expert_wins in (('new_combos', 3), ('new_cards', 1)):
            for k in range(4):
                for condition, points in (('empty', 0), ('expert', 1 if k < expert_wins else 0)):
                    rows.append({**pair_row(condition, None, 'paper_big_money', 0, points), 'panel': panel, 'block': f'{panel}:{k}:0'})
        report = quick_report.analyze(rows)
        moved = report['transfer']
        self.assertEqual((report['games'], report['replay'], list(moved)), (16, None, ['new_combos', 'new_cards']))
        self.assertEqual((moved['new_combos']['expert']['mean'], moved['new_combos']['empty']['mean'], moved['new_combos']['difference']['units']), (0.75, 0.0, 4))
        self.assertEqual((moved['new_cards']['difference']['mean'], moved['new_cards']['games']), (0.25, {'empty': 4, 'expert': 4}))
        self.assertEqual(moved['new_cards']['by_bot']['expert'], {'paper_big_money': 0.25})
        text = quick_report.summarize(report)
        self.assertIn('New kingdoms including held-out cards', text)
        self.assertIn('Difference: +0.750', text)

    def test_replay_disables_paid_writer_and_preserves_the_arms(self):
        replay = PRACTICE['pairs']['replay']
        self.assertEqual([arm['name'] for arm in replay['arms']], list(quick_report.ARM_NAMES))
        self.assertEqual(replay['bot_test_blocks'], PRACTICE['pairs']['bot_test_blocks'])   # the same test games as the study it replays
        self.assertFalse(replay['writer']['model'].endswith(':free'))
        self.assertEqual(replay['writer']['cap_usd'], 0)
        price = PROTOCOL['prices_usd_per_million_tokens'][replay['writer']['model']]
        self.assertEqual((replay['writer']['prefill'], replay['writer']['sample']), (price['prefill'], price['sample']))


if __name__ == '__main__':
    unittest.main()
