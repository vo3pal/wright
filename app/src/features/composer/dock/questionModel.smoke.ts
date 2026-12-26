// Answering an ask_user call: what a click, a typed answer, the pager's arrow, the arrow keys and Enter do, and when the answer is sent.
import assert from "node:assert/strict";
import type { AskQuestion } from "@/protocol/questions";
import { answerText, confirm, emptyDraft, enter, goTo, moveHighlight, next, optionKey, pick, replyOf, typed } from "./questionModel";

const style: AskQuestion = { question: "Which style?", options: [{ label: "Low-poly" }, { label: "Cartoony" }, { label: "Realistic" }], multiSelect: false };
const extras: AskQuestion = { question: "Which extras?", options: [{ label: "Sell" }, { label: "Deal" }, { label: "Search" }], multiSelect: true };
const currency: AskQuestion = { question: "Which currency?", options: [{ label: "Coins" }, { label: "Gems" }], multiSelect: false };

// One question, one answer: the first pick sends it.
{
  const one = [style];
  const picked = pick(emptyDraft(one), one, 1);
  assert.deepEqual(picked.send, { answers: [{ picked: [1] }] });
  assert.deepEqual(typed(emptyDraft(one), one, "  voxel, like the lobby ").send, { answers: [{ text: "voxel, like the lobby" }] });
  assert.deepEqual(next(emptyDraft(one)).send, { skip: true }, "moving past the only question unanswered skips the call");
  assert.equal(pick(emptyDraft(one), one, 9).send, undefined, "an option that is not there does nothing");
  assert.equal(typed(emptyDraft(one), one, "   ").send, undefined, "blank words are no answer");
}

// A multi-select question toggles, and is sent by Send.
{
  const one = [extras];
  let draft = pick(emptyDraft(one), one, 2).draft;
  draft = pick(draft, one, 0).draft;
  assert.deepEqual(draft.picks[0], [2, 0]);
  assert.equal(pick(draft, one, 0).send, undefined, "a toggle never sends");
  draft = pick(draft, one, 2).draft;
  assert.deepEqual(draft.picks[0], [0], "a second click takes the option off");
  assert.deepEqual(confirm(draft).send, { answers: [{ picked: [0] }] });
  const both = typed(pick(emptyDraft(one), one, 1).draft, one, "and a wishlist");
  assert.deepEqual(both.send, { answers: [{ picked: [1], text: "and a wishlist" }] }, "typed words go beside the picks of a multi-select question");
  assert.deepEqual(confirm(emptyDraft(one)).send, { skip: true }, "Send with nothing picked leaves it to Wright");
}

// Several questions: each is dealt with in turn, and the answer goes once all are.
{
  const all = [style, extras, currency];
  let step = pick(emptyDraft(all), all, 0);
  assert.equal(step.send, undefined);
  assert.equal(step.draft.step, 1, "a pick moves on to the next question");
  assert.deepEqual(step.draft.done, [true, false, false]);
  step = pick(step.draft, all, 1);
  assert.equal(step.draft.step, 1, "a multi-select question waits for Next");
  step = confirm(step.draft);
  assert.equal(step.draft.step, 2);
  // Back to the first question to change it: the last one is still open, so nothing is sent yet.
  const revisited = pick(goTo(step.draft, 0), all, 2);
  assert.equal(revisited.send, undefined);
  assert.equal(revisited.draft.step, 2, "after a change it returns to the question still open");
  const sent = typed(revisited.draft, all, "shards");
  assert.deepEqual(sent.send, { answers: [{ picked: [2] }, { picked: [1] }, { text: "shards" }] });

  // Skipping one of several leaves only that choice to Wright.
  const skippedOne = pick(confirm(next(emptyDraft(all)).draft).draft, all, 1);
  assert.deepEqual(skippedOne.send, { answers: [{}, {}, { picked: [1] }] });
  // Skipping every one is a skip of the whole call.
  assert.deepEqual(next(next(next(emptyDraft(all)).draft).draft).send, { skip: true });
  // Forward past an answered question only shows the next one, and keeps its answer.
  const answered = goTo(pick(emptyDraft(all), all, 2).draft, 0);
  const forward = next(answered);
  assert.deepEqual([forward.send, forward.draft.step, forward.draft.picks[0]], [undefined, 1, [2]]);
  // Forward from the last answered question goes to the one still open.
  const lastDone = goTo(pick(goTo(emptyDraft(all), 2), all, 0).draft, 2);
  assert.equal(next(lastDone).draft.step, 0);
  // Forward on a multi-select question keeps its picks, as Next does.
  const multiForward = next(pick(goTo(emptyDraft(all), 1), all, 2).draft);
  assert.deepEqual([multiForward.draft.picks[1], multiForward.draft.done[1]], [[2], true]);
  // A pick replaces what was typed for a one-answer question, and typing replaces its pick.
  const retyped = typed(goTo(pick(emptyDraft(all), all, 0).draft, 0), all, "my own");
  assert.deepEqual([retyped.draft.picks[0], retyped.draft.texts[0]], [[], "my own"]);
  const repicked = pick(goTo(retyped.draft, 0), all, 1);
  assert.deepEqual([repicked.draft.picks[0], repicked.draft.texts[0]], [[1], ""]);
}

// Arrow keys and Enter in an empty message box.
{
  const one = [style];
  const fresh = emptyDraft(one);
  assert.equal(enter(fresh, one), null, "Enter with nothing highlighted never answers");
  assert.equal(moveHighlight(fresh, one, 1).highlight, 0);
  assert.equal(moveHighlight(fresh, one, -1).highlight, 2, "up from nothing lands on the last option");
  assert.equal(moveHighlight(moveHighlight(fresh, one, -1), one, 1).highlight, 0, "the highlight wraps");
  assert.deepEqual(enter(moveHighlight(moveHighlight(fresh, one, 1), one, 1), one)?.send, { answers: [{ picked: [1] }] });
  const many = [extras];
  const toggled = enter(moveHighlight(emptyDraft(many), many, 1), many);
  assert.deepEqual([toggled?.draft.picks[0], toggled?.send], [[0], undefined], "Enter on a multi-select option toggles it");
  assert.deepEqual(enter({ ...toggled!.draft, highlight: null }, many)?.send, { answers: [{ picked: [0] }] }, "Enter with picks and no highlight sends them");
  assert.equal(enter(emptyDraft(many), many), null);
  assert.equal(goTo(fresh, 0), fresh, "going to the question on screen changes nothing");
}

assert.deepEqual(replyOf({ step: 0, picks: [[2, 0]], texts: [" x "], done: [true], highlight: null }), { answers: [{ picked: [0, 2], text: "x" }] });
assert.equal(optionKey(0) + optionKey(3), "AD");
assert.equal(answerText({ picked: ["Sell", "Search"], text: "and a wishlist" }), "Sell, Search · and a wishlist");
assert.equal(answerText(undefined), "");

console.log("question model smoke: ok");
