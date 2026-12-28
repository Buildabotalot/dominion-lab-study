// Buy menus from Dominion: A New Frontier for AI Research, Table 2.
// Adapted priorities/thresholds: domray 1e1c857da3ba57cd85b49706d32205910c74a79f.
// See research/vendor/domray/LICENSE and docs/PAPER_BASELINES.md.
import { CARDS } from './cards.js';
import { choose, Memory } from './agents.js';

const menus = {
  paper_big_money: ['Big Money', [['Gold', 99], ['Silver', 99]]],
  paper_big_smithy: ['Big Smithy', [['Gold', 99], ['Smithy', 1], ['Silver', 99]]],
  paper_big_militia: ['Big Militia', [['Gold', 99], ['Militia', 1], ['Silver', 99]]],
  paper_double_witch: ['Double Witch', [['Witch', 1], ['Gold', 99], ['Witch', 1], ['Silver', 99]]],
  paper_village_smithy: ['Village/Smithy Engine', [['Gold', 99], ['Smithy', 5], ['Militia', 1], ['Village', 5], ['Silver', 99]]],
  paper_provincial_menu: ['Published Provincial menu', [['Witch', 1], ['Gold', 99], ['Militia', 1], ['Witch', 1], ['Market', 3], ['Silver', 99]]],
};
export const PAPER_BOT_IDS = Object.freeze(Object.keys(menus));
export function paperBotSpec(id) {
  if (!Object.hasOwn(menus, id)) throw new Error('unknown_paper_bot');
  const [name, menu] = menus[id];
  return { id, name, menu: structuredClone(menu), provenance: 'paper-menu-adaptation-1',
    sourceCommit: '1e1c857da3ba57cd85b49706d32205910c74a79f',
    limitation: 'Published menu and supported priorities; not a reproduction of full Provincial training or paper win rates.' };
}
const priority = { Laboratory: 107, Market: 105, Festival: 103, Village: 100, Cellar: 79,
  Witch: 71, 'Council Room': 64, Smithy: 63, Militia: 52, Mine: 12, Moat: 9,
  Remodel: 4, Workshop: 3, Chapel: 2, Merchant: 25 };
// Correct the reference's misspelled "Dutchy"; document this intentional deviation.
const discardPriority = { Estate: 20, Duchy: 20, Province: 20, Curse: 19, Copper: 18 };

export function choosePaperBot(view, events, id) {
  const { menu, name } = paperBotSpec(id), d = view.decision;
  if (!d) throw new Error('no_decision');
  const pick = (options, reason) => ({ selection: options.map(o => o.id),
    rationale: `${name}: ${reason}`, memoryUsed: [] });
  const offered = c => d.options.find(o => o.card === c);
  const end = () => d.options.find(o => o.action === 'end');
  if (d.kind === 'buy' || d.kind === 'gain') {
    // Replay only the player's public gains. Trashing does not replenish a menu slot.
    // Each repeated slot is consumed separately, matching mutable reference menus.
    for (const e of events) if (e.kind === 'gain' && e.player === view.you) {
      const slot = menu.find(([card, n]) => card === e.card && n > 0);
      if (slot) slot[1]--;
    }
    const victory = offered('Province') || (view.supply.Province < 3 && offered('Duchy')) ||
      (view.supply.Province < 2 && offered('Estate'));
    const option = victory || menu.filter(([, n]) => n > 0).map(([c]) => offered(c)).find(Boolean);
    if (option) return pick([option], 'first legal unexhausted menu entry, after victory thresholds');
    if (d.kind === 'buy') return pick([end()], 'no affordable desired card');
    // Our gain choices can be mandatory. Reference's [0] fallback can be illegal;
    // retain a deterministic, explicitly documented legal completion.
    return pick(d.options.slice(0, d.min), 'mandatory gain fallback');
  }
  if (d.kind === 'action') {
    const ordered = d.options.filter(o => o.card).sort((a, b) => (priority[b.card] ?? -1) - (priority[a.card] ?? -1));
    return pick([ordered[0] || end()], 'reference action priority');
  }
  if (d.kind === 'discard') {
    const rank = o => discardPriority[o.card] ?? (-100 - CARDS[o.card].cost);
    return pick([...d.options].sort((a,b) => rank(b) - rank(a)).slice(0,d.min), 'reference discard priority');
  }
  // Supported menus purchase no trash/gain actions. These legal completion
  // heuristics cover unusual externally supplied states, and are not claimed as
  // an exact port of Provincial's card-specific reaction code.
  return choose(view, events, new Memory(), 'money');
}
