"""Pinned external rules comparator. Never imported by the player environment."""
import hashlib
import json
import pathlib
import sys
import types
import traceback

root = pathlib.Path(sys.argv[1]).resolve()
manifest = json.loads(pathlib.Path("research/pyminion-reference.json").read_text())
for entry in manifest["files"]:
    data = (root / entry["path"]).read_bytes()
    actual = hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data).hexdigest()
    if actual != entry["sha"]:
        raise ValueError("Reference source mismatch: " + entry["path"])
# Bypass only the package __init__ distribution-version lookup: the snapshot is
# not pip-installed. All rule modules below are the verified, unmodified source.
package = types.ModuleType("pyminion")
package.__path__ = [str(root / "pyminion")]
sys.modules["pyminion"] = package
from pyminion.core import Card, CardType
from pyminion.player import Player
from pyminion.game import Game
from pyminion.expansions import base

cards = {c.name: c for c in vars(base).values() if isinstance(c, Card)}

class Decisions:
    def __init__(self, case):
        self.case = case
        self.reaction_frames = []

    def select(self, kind, valid_cards):
        remaining = list(valid_cards)
        chosen = []
        for name in self.case.get(kind, []):
            card = next(c for c in remaining if c.name == name)
            remaining.remove(card)
            chosen.append(card)
        return chosen

    def discard_decision(self, valid_cards, **kwargs):
        return self.select("discard", valid_cards)

    def trash_decision(self, valid_cards, **kwargs):
        return self.select("trash", valid_cards)

    def gain_decision(self, valid_cards, **kwargs):
        return self.select("gain", valid_cards)

    def binary_decision(self, game, **kwargs):
        self.reaction_frames.append({"attackerHand": len(game.players[0].hand), "coins": game.players[0].state.money})
        return self.case.get("block", False)

    def effects_order_decision(self, **kwargs):
        return 0

def run(case):
    decider = Decisions(case)
    players = [Player(decider, player_id=str(i)) for i in range(2)]
    game = Game(players, [base.base_set], [cards[c] for c in case["kingdom"]], random_order=False, log_stdout=False)
    game.supply = game._create_supply()
    for card in game.all_game_cards:
        card.set_up(game)
    for p, fixture in zip(players, case["players"]):
        p.hand.on_add = lambda card, p=p: game.effect_registry.on_hand_add(p, card, game)
        p.hand.on_remove = lambda card, p=p: game.effect_registry.on_hand_remove(p, card, game)
        for zone, field in [("hand", "hand"), ("deck", "deck"), ("discard", "discard_pile"), ("play", "playmat")]:
            for name in fixture[zone]:
                getattr(p, field).add(cards[name])
        p.state.actions = case["actions"]
    for name, n in case.get("supplyOverrides", {}).items():
        game.supply.get_pile(name).cards = [cards[name]] * n
    for name in case["plays"]:
        players[0].play(cards[name], game)
    names = lambda pile: [c.name for c in pile]
    return {"state": {
        "actions": players[0].state.actions, "buys": players[0].state.buys, "coins": players[0].state.money,
        "players": [{"hand": names(p.hand), "deck": names(p.deck), "discard": names(p.discard_pile), "play": names(p.playmat)} for p in players],
        "trash": names(game.trash), "supply": {pile.name: len(pile) for pile in game.supply.piles},
        "scores": [sum(c.score(p) for c in p.get_all_cards() if hasattr(c, "score")) for p in players],
    }, "reactionFrames": decider.reaction_frames}

def compare_game(case):
    players = [Player(Decisions({}), player_id=str(i)) for i in range(2)]
    game = Game(players, [base.base_set], [cards[name] for name in case["kingdom"]],
                random_order=False, log_stdout=False)
    game.start()
    def supply():
        return {pile.name: len(pile) for pile in game.supply.piles}
    assert supply() == case["supply"], "starting piles"
    for p, initial in zip(players, case["players"]):
        # Couple the opening deal only after independently checking its contents.
        assert sorted(c.name for c in p.get_all_cards()) == sorted(initial["deck"] + initial["hand"])
        p.deck.cards = [cards[name] for name in initial["deck"]]
        p.hand.cards = [cards[name] for name in initial["hand"]]
    first = case["turns"][0]["actor"]
    shuffles = 0
    for index, turn in enumerate(case["turns"]):
        seat = (first + index) % 2
        assert seat == turn["actor"] and not game.is_over()
        p = players[seat]
        game.current_player = p
        p.start_turn(game)
        orders = list(turn["shuffles"])
        def bind_shuffle(owner, owner_seat):
            def shuffle():
                record = orders.pop(0)
                assert record["seat"] == owner_seat, "shuffle seat"
                order = record["order"]
                assert sorted(order) == sorted(c.name for c in owner.deck), "shuffle membership"
                owner.deck.cards = [cards[name] for name in order]
                if owner.deck.on_shuffle:
                    owner.deck.on_shuffle()
            return shuffle
        for owner_seat, owner in enumerate(players):
            owner.deck.shuffle = bind_shuffle(owner, owner_seat)
        shuffles += len(orders)
        reactions = list(turn["reactions"])
        for play in turn["plays"]:
            name = play["card"]
            p.decider.case = play
            if name in ("Militia", "Witch"):
                defender = players[1 - seat]
                reaction = reactions.pop(0)
                assert reaction["canBlock"] == any(c.name == "Moat" for c in defender.hand)
                defender.decider.case = reaction
                defender.decider.reaction_frames.clear()
            p.play(cards[name], game)
            if name in ("Militia", "Witch"):
                assert bool(defender.decider.reaction_frames) == reaction["canBlock"], "Moat opportunity"
        assert not reactions
        assert len(turn["purchases"]) <= len(turn["buyBalances"]), "unaccounted purchase"
        for buy_index, balance in enumerate(turn["buyBalances"]):
            assert [p.state.actions, p.state.buys, p.state.money] == balance, f"turn {index + 1} buy resources"
            if buy_index < len(turn["purchases"]):
                p.buy(cards[turn["purchases"][buy_index]], game)
        assert sorted(c.name for c in game.trash) == turn["trash"], f"turn {index + 1} trash"
        p.start_cleanup_phase(game)
        p.end_turn(game)
        assert not orders and supply() == turn["supply"], f"turn {index + 1} supply/chance"
        assert game.is_over() == turn["terminal"], f"turn {index + 1} termination"
        for player, expected in zip(players, turn["players"]):
            zones = {"hand": [c.name for c in player.hand], "deck": [c.name for c in player.deck],
                     "discard": sorted(c.name for c in player.discard_pile), "play": [c.name for c in player.playmat],
                     "turns": player.turns}
            assert zones == expected, f"turn {index + 1} player zones"
    result = case["result"]
    assert [p.get_victory_points() for p in players] == result["scores"]
    assert [players.index(p) for p in game.get_winners()] == result["winners"]
    return shuffles

if sys.argv[2:] == ["--games"]:
    cases = json.load(sys.stdin)
    shuffles = sum(compare_game(case) for case in cases)
    coverage = {}
    for attack in ("Militia", "Witch"):
        turns = [turn for case in cases if case["focus"] == attack for turn in case["turns"]]
        reactions = [r for turn in turns for r in turn["reactions"]]
        coverage[attack] = {"played": len(reactions), "blocked": sum(r["block"] for r in reactions),
                            "declinedMoat": sum(r["canBlock"] and not r["block"] for r in reactions),
                            "discardedCards": sum(len(r["discard"]) for r in reactions)}
        assert coverage[attack]["blocked"] and coverage[attack]["declinedMoat"]
    assert coverage["Militia"]["discardedCards"]
    multiple_purchases = sum(len(t["purchases"]) > 1 for c in cases for t in c["turns"])
    assert multiple_purchases > 0
    action_names = {play["card"] for case in cases for turn in case["turns"] for play in turn["plays"]
                    if CardType.Action in cards[play["card"]].type}
    kingdom_cards = {name for case in cases for name in case["kingdom"]}
    assert action_names == kingdom_cards - {"Gardens"}
    assert any("Gardens" in turn["purchases"] for case in cases for turn in case["turns"])
    endings = [case["result"]["reason"] for case in cases]
    assert "three_piles_empty" in endings and "province_empty" in endings
    print(json.dumps({"games": len(cases), "matchedTurnBoundaries": sum(len(c["turns"]) for c in cases),
                      "matchedShuffles": shuffles, "attacks": coverage, "actionCardsPlayed": sorted(action_names),
                      "multiplePurchaseTurns": multiple_purchases,
                      "endings": {reason: endings.count(reason) for reason in sorted(set(endings))},
                      "scope": "Matched chance and scripted decisions. Discard order normalized at turn boundaries."}))
    sys.exit(0)

results = []
for case in json.load(sys.stdin):
    try:
        results.append(run(case))
    except Exception as error:
        frame = traceback.extract_tb(error.__traceback__)[-1]
        results.append({"error": {"type": type(error).__name__,
            "file": str(pathlib.Path(frame.filename).relative_to(root)) if pathlib.Path(frame.filename).is_relative_to(root) else pathlib.Path(frame.filename).name,
            "line": frame.lineno}})
print(json.dumps(results))
