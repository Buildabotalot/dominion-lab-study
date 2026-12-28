"""Bounded source audit, not a full-game reproduction or dependency of our engine.

Use: python3 research/check-chelsea-reference.py PRIVATE_PINNED_GAME_PY
Source commit: e913b249343c7c9f0ca383d057c5be34d2066131.
The upstream source is not redistributed here.
"""
import ast
import hashlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

source = Path(sys.argv[1]).read_bytes()
blob = hashlib.sha1(b"blob " + str(len(source)).encode() + b"\0" + source).hexdigest()
assert blob == "5a823d694c41432eb6d568e07b7149932ca75665", "Reference source differs"


class Card:
    def __init__(self, name, cost=0, action=False):
        self.name, self.cost, self.action = name, cost, action
        self.victory_points = SimpleNamespace(invoke=lambda *args: 0)

    def is_action(self):
        return self.action

    def play(self, *args):
        pass  # Resource checks must apply even to a no-op Action.


def constructor(name):
    def make():
        return Card(name)
    make.__name__ = name
    return make


class Handle:
    name = "audit-player"

    def __getattr__(self, name):
        if name.startswith("notify_"):
            return lambda *args: None
        raise AttributeError(name)


# Execute only the inspected state/game classes, with inert cards and notification
# callbacks. No upstream module imports, package installation or network access.
tree = ast.parse(source)
classes = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name in {"PlayerState", "Game"}]
assert len(classes) == 2
namespace = {name: constructor(name) for name in ["estate", "duchy", "province", "curse", "copper", "silver", "gold"]}
namespace["Phase"] = SimpleNamespace(ACTION=0, BUY=1)
exec(compile(ast.Module(body=classes, type_ignores=[]), "pinned-reference", "exec"), namespace)
game = namespace["Game"]([constructor("smithy")])
player = Handle()
state = namespace["PlayerState"](game, player)
game.player_handles = [player]
game.player_state_by_handle = {player: state}

observed = {"kingdomActionPile": len(game.card_piles_by_name["smithy"]),
            "cursePile": len(game.card_piles_by_name["curse"])}
game.current_phase = namespace["Phase"].BUY
assert state.buys == 0 and state.coins == 0
game.buy_card_for(player, "copper")
observed["buyWithZeroBuys"] = {"buysAfter": state.buys, "cardsGained": len(state.discard)}

game.current_phase = namespace["Phase"].ACTION
state.hand = [Card("smithy", action=True)]
assert state.actions == 0
game.play_card_for(player, "smithy")
observed["actionWithZeroActions"] = {"actionsAfter": state.actions, "cardsPlayed": len(state.play_area)}

assert observed == {"kingdomActionPile": 8, "cursePile": 20,
                    "buyWithZeroBuys": {"buysAfter": -1, "cardsGained": 1},
                    "actionWithZeroActions": {"actionsAfter": -1, "cardsPlayed": 1}}
print(json.dumps({"sourceCommit": "e913b249343c7c9f0ca383d057c5be34d2066131", "sourceBlob": blob,
                  "observed": observed, "scope": "Four reproduced setup/resource-validation defects in isolated class methods; not a full-engine test."}, indent=2))
