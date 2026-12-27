# Wright planning: full reference

## 1. A worked interview

Round 1, after reading an empty place:

> Before I write anything, three things. My guesses are in brackets; "yes" is enough.
> 1. What does the player do most of the time? [Click to collect coins, then spend them on upgrades that make collecting faster.]
> 2. How long is one session meant to be? [Ten to fifteen minutes, with a reason to come back the next day.]
> 3. Is it one place, or a lobby with separate areas? [One place with zones that unlock.]

After the answers, write `Overview` only, and end the turn like this:

> I wrote the [Overview](plan:Overview). Collecting coins is confirmed. Three zones and no trading are suggestions. Next: how players earn their first upgrade.

Follow the user's priorities rather than a fixed sequence. For visuals, ask in the reply: "Should the inventory borrow the thick outlines from A, the highlights from B, or both?" Record the agreed treatment in `UI style` and link the affected screens. An icon example does not specify a whole screen. Do not generate a substitute.

If that resolves the last design question, update the affected checks and call `finish_plan` in the same turn. Do the same after a revision, or on the first turn if the brief was complete. The card is where the user chooses implementation or more changes. Never ask "Does this look good?" before showing it.

## Deep dive: one decision across a game

Example brief: "I want diving to feel risky, but players should always know when to turn back." The goal is confirmed. The following mechanics and numbers are proposals, not defaults. Use existing note names if they differ.

1. `read_plan` with `folder: "Systems/Diving"` shows immediate notes and child folders. Descend into Oxygen. Search for "air" and "tank" as well as "oxygen" across the plan to find references without links. Read the current rules and relevant headings; don't load every note.
2. `Systems/Diving/Overview` describes the choice between returning with treasure and risking another descent. It links `[[Systems/Diving/Oxygen/Overview|Oxygen]]`, the travel rules and the consequence of surfacing. It does not copy drain rates.
3. `Systems/Diving/Oxygen/Overview` owns the transitions: surface, submerged, low air, empty, recovery. Specify which event wins if the player surfaces as the last unit is spent. Connect each transition to the feedback and next state. Split rate calculation from the warning policy because each can change independently.
4. `Systems/Diving/Oxygen/Drain` owns rates. Example proposal: consume 1 unit/s above the 20 m line, 2 at or below it. Start at 12 units, spend 3 s at 19 m and 2 s at 20 m: 12 - 3 - 4 = 5. Clamp at zero; round only the display. Decide whether a depth crossing mid-tick changes part of that tick. Define the game's stud-to-meter conversion in the travel note, not here.
5. `Systems/Diving/Oxygen/Warnings/Return estimate` compares remaining air with the cost of the route home. Link `[[Systems/Diving/Oxygen/Drain#Rates|air cost]]` and the ascent-speed rule. At 5 units left with a 5-unit journey a warning at strictly less than the cost is too late. Propose a safety margin and ask whether it should assume a direct ascent or a route around obstacles. `UI/Dive HUD` owns the cue, not the formula.
6. Test the interaction, not just each isolated piece. If a better tank adds capacity but fins change travel time, show how each affects the same trip. Check boundary depth, resuming after a server delay, a second warning near the threshold, and what survives a disconnect. Keep unresolved choices out of implementation checklists.

If the user now says "Fins only affect horizontal speed", read the speed rule with `links:true`. Follow its backlinks to the return estimate, equipment display and tutorial. Search for old claims such as "faster ascent". Patch only the contradicted passages and checks. Preserve proposed values as proposals. Don't assume the answer for detours.

Possible reply: "Fins now shorten the swim back to the ascent point, not the climb. I updated [return estimates](plan:Systems/Diving/Oxygen/Warnings/Return%20estimate) and the equipment description. Should the warning allow time to swim around a cave wall?"

## 2. Example plan: a simulator

`Overview` (pinned):

```md
# Coin Rush

A clicker simulator: collect coins, buy pets that collect for you, unlock zones with better coins.

## Pillars
- Something new unlocks every two minutes for the first twenty.
- Everything works on a phone with one thumb.

## Milestones
- [ ] [[Core loop]]: collect, sell, upgrade
- [ ] [[Systems/Pets]]: hatch, equip, auto-collect
- [ ] [[Systems/Zones]]: three zones behind coin gates
- [ ] [[Economy and saving]]: data survives a rejoin
- [ ] [[UI]]: HUD, shop, inventory on phone and desktop
```

`Systems/Pets`:

```md
# Pets

Eggs cost coins. A hatched pet follows the player and collects coins within 12 studs every second.

| Egg | Price | Pets (chance) |
| --- | ---: | --- |
| Basic | 250 | Cat 60%, Dog 35%, Fox 5% |
| Golden | 5,000 | Lion 70%, Dragon 30% |

## Done when
- [ ] Buying a Basic egg with 250 coins leaves 0 and adds one pet to the inventory
- [ ] An equipped pet follows within 6 studs and collects a coin 10 studs away without the player moving
- [ ] At most 3 pets can be equipped; a fourth shows "Unequip one first"
- [ ] Pets and which are equipped survive a rejoin

## Open questions
- Should pets be tradable later? Not planned for now.
```

## 3. Starting points by genre

- **Simulator:** Core loop (collect, sell, upgrade), Systems/Tools, Systems/Pets, Systems/Zones, Systems/Rebirth, Economy and saving, UI.
- **Tycoon:** Core loop (earn, buy the next button, expand), Systems/Droppers and conveyor, Systems/Plot ownership, Systems/Upgrades, Economy and saving, UI. Decide early whether plots are claimed or assigned.
- **Obby:** Core loop (run, checkpoint, finish), Systems/Checkpoints, Systems/Stages (a table of stages with their gimmick), Systems/Timer and leaderboard, UI. Plan stages in groups of five with one new obstacle idea per group.
- **Round-based:** Core loop (lobby, round, results), Systems/Round manager, Systems/Teams or roles, Systems/Maps and voting, Systems/Rewards, UI. Write the state machine of a round as a numbered list before anything else.

## 4. Checks by kind of system

- **Purchases:** the balance before and after, the item granted, a second buy with too few coins refused.
- **Saving:** a value changed, the player leaves and rejoins, the value is still there.
- **UI:** opens from its button, closes with X and Escape, fits a phone (`ui_layout_check` lists nothing).
- **Combat or hazards:** damage numbers, cooldowns, and what a miss looks like.
- **Rounds:** each state reached in order with the timer shown, and the round ending when the last player is out.
