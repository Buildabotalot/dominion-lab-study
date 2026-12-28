# Pinned policy reference

Source: [aronsar/domray](https://github.com/aronsar/domray/tree/1e1c857da3ba57cd85b49706d32205910c74a79f), commit `1e1c857da3ba57cd85b49706d32205910c74a79f`.

| Local file | Upstream path | SHA-256 |
| --- | --- | --- |
| `provincial_agent.py` | `domray/env/domrl/agents/provincial_agent.py` | `870aab90adb6ab99147add90c3b137cb01a3b0dd909f0b6db42d2dc8e7af2a50` |
| `LICENSE` | `domray/env/LICENSE` | `394d24e63b9b8520dea313acb4a81a02cde408981acc247943b792eeea4f7e3a` |

The policy priorities come from [techmatt/Provincial](https://github.com/techmatt/Provincial/tree/3e636570d7ef359b823cb0dab3c5f8c3f1cb36b2), which GitHub lists as MIT.

The only change to the Python file removes a tracking parameter from a comment URL. Upstream SHA-256 was `98227aa5bf485816c1846b11a76eca7ac8d2ab9f6ea3a960df13d6173163a6da`. The MIT notice is retained. The application does not import this Python source or upstream engine. A conformance test checks the source hash, extracts only `provincial_buy_menu` with Python's AST, and compares 168 legal purchase fixtures against our JavaScript adaptation. It supplies the upstream thresholds and a stub card lookup, so this is a policy-function check, not an engine comparison.

See [policy scope and deviations](../../../docs/PAPER_BASELINES.md). These files are researcher/test inputs and are never included in the player interface or dashboard bundle.
