---
name: wright-debugging
description: "Use when something is broken, errors appear in the output, or a feature does nothing: reproduce it in a playtest, find the cause from evidence instead of guessing, fix the smallest thing, and rerun the same test."
---

# Wright debugging

## When to Load

A bug report, an error message, "it doesn't work", or a playtest that failed. If you need them, `wright-playtesting` has recipes for driving the game and `wright-research` for an unfamiliar error or API.

## Quick Reference

Follow the steps in order. Do not edit code before step 4.

1. **Pin down the symptom.** The exact error text with its script and line, or the exact behaviour: what was done, what happened, what should have happened. An @ reference or the user's words tell you where to start.
2. **Reproduce it.** `start_playtest` in play mode, do what the user did, `get_playtest_output` with `filter: "error+warn"`. If it does not reproduce, say so and ask what differs instead of changing code.
3. **Locate it.** An error names a script and a line: `read_script` around that line. No error: `grep` for the names involved (the button, the remote, the value) and read the code on both sides, client and server.
4. **Find the cause with a check, not a guess.** Form one hypothesis and test it by reading live state with `run_luau` on `"server"` or `"client"` while the playtest runs: does the instance exist, what is the value, did the event connect. Keep going until the evidence explains the symptom.
5. **Fix the cause with the smallest change** (`patch_script`). Stop the playtest first. Do not rewrite working code around the bug.
6. **Rerun the same reproduction.** The symptom must be gone and nothing new in the output.
7. **Report** the cause in one sentence, the change, and what you observed after it.

Where bugs usually are:

- **Silence, no error:** the script is in a container where it never runs, it is `Disabled`, an event was never connected, or a `WaitForChild` is still waiting.
- **Works in Studio edit, not in play:** code ran on the wrong side. The server cannot see what a client created, and a client cannot change what the server owns.
- **Nil errors:** something was read before it existed. Check the path, then the timing.
- **Fires twice or many times:** a connection made inside another connection, or no debounce.
- **Only the first time, or only the first player:** state not reset, or `PlayerAdded` missed.

If two attempts at a fix fail, stop patching. Re-read the evidence, widen the search (`grep` for other writers of the same value), or look the behaviour up.

> Error table, live checks and worked examples: references/full.md
