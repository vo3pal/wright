# Wright verification: full reference

## 1. A brief, written out

Request: "Add a coin shop that sells a sword and a shield."

```text
What
- ShopServer (Script): prices on the server, a BuyItem RemoteEvent, checks the player can afford it
- ShopGui (ScreenGui): button to open, panel with two item cards and prices, close button
- ShopClient (LocalScript in ShopGui): open and close, fire BuyItem, show the result
Look
- Matches the place's HUD: dark navy panels, white Gotham text, gold for prices, rounded corners
Done when
- With 100 coins, buying the Sword (50) leaves 50 coins and puts a Sword in the Backpack
- With 30 coins, buying the Shield (75) changes nothing and the panel says "Not enough coins"
- The panel opens and closes, and fits a 1280x720 screenshot without clipping
```

Each done-when line names an action, a starting state and a result a tool can read.

## 2. Done-when checks by kind of task

| Task | Good checks | How to check |
| --- | --- | --- |
| Currency, shop, purchase | coins before and after; item granted; refused when too poor | `run_luau` on `"server"` to set coins, `ui_click` to buy, `run_luau` to read coins and Backpack |
| Saving | value set, player rejoin simulated, value back | `run_luau` on `"server"`: call the save and load functions directly; a real rejoin cannot be tested in one solo playtest, so say so |
| Round loop | status text changes from intermission to round; timer counts down | read the status value, `wait` a few seconds (or past the intermission), read it again; shorten a long timer on the server |
| Kill brick, damage, hazard | touching it lowers Health to 0 | `send_input` to walk onto it, or move the character with `run_luau` on `"server"`, then read Health |
| Door, pickup, trigger | state before and after the touch or click | read the property or attribute, act, read again |
| UI screen | opens, closes, text fits, buttons do their job | `screenshot` in edit mode for layout; `ui_snapshot` and `ui_click` in play mode for behaviour |
| Building, level, map | in place, to scale, nothing floating, matches the look | `screenshot` with `lookAt`, from the player's height as well as from above |
| Bug fix | the error no longer appears; the behaviour is right | reproduce first, fix, run the same steps again and read `get_playtest_output` |

Things one solo playtest cannot settle, so say they were not tested: anything needing two players (trading, PvP, team balance), real purchases and product ids, a real server restart, other devices (unless a screenshot at that size was taken).

## 3. The critique pass

After the build, before the proof:

1. `screenshot` (with `lookAt` for a build; plain for UI in edit mode).
2. Go through the checklist in the skill. Write down the three worst problems.
3. Fix those with targeted edits (`set_property`, `patch_script`), not by rebuilding.
4. `screenshot` again. Stop after the second round even if small things remain; list them in the report.

Then run the done-when checks. The critique is about how it looks and reads; the checks are about whether it works. Do both.

## 4. The final answer

Keep it short. One line on what was built, then the checks:

```text
Built the coin shop: ShopServer, ShopGui and ShopClient.

- Verified: with 100 coins, buying the Sword left 50 and added a Sword to the Backpack (read on the server).
- Verified: with 30 coins, the Shield was refused and the panel said "Not enough coins" (ui_snapshot).
- Verified: the panel fits a 1280x720 screenshot.
- Not tested: real Robux purchases, which need a published place and a real product id.
```

Do not say "everything works". Say what was seen.
