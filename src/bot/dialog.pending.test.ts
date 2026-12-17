import { test } from "node:test";
import assert from "node:assert/strict";
import { DialogManager, type DialogCtx } from "./dialog.js";
import type { UserDialogRequest, UserDialogResult } from "../claude/types.js";

function askPayload(questions: Array<Record<string, unknown>>): UserDialogRequest {
  return {
    requestId: `d-${Math.random().toString(36).slice(2)}`,
    dialogKind: "ask_user_question",
    payload: { questions },
  };
}

const ONE_Q = [{ header: "Lang", question: "Which language?", multiSelect: false, options: [{ label: "TypeScript" }, { label: "Rust" }] }];
const TWO_Q = [
  { header: "A", question: "First?", multiSelect: false, options: [{ label: "a1" }, { label: "a2" }] },
  { header: "B", question: "Second?", multiSelect: false, options: [{ label: "b1" }, { label: "b2" }] },
];
const MULTI_Q = [
  { header: "Feats", question: "Which features?", multiSelect: true, options: [{ label: "f1" }, { label: "f2", description: "second" }, { label: "f3" }] },
];

function makeApi() {
  const edits: string[] = [];
  const marks: unknown[] = [];
  const api = {
    sendMessage: async () => ({ message_id: 5 }),
    editMessageText: async (_c: number, _m: number, text: string) => {
      edits.push(text);
      return {};
    },
    editMessageReplyMarkup: async (_c: number, _m: number, extra: { reply_markup?: unknown }) => {
      marks.push(extra.reply_markup);
      return {};
    },
    deleteMessage: async () => ({}),
  };
  return { api, edits, marks };
}

function ctxFor(api: unknown, chatId = 1): DialogCtx {
  return { api, chatId, indicator: { activity() {} } as never, timeoutMs: 60_000 } as DialogCtx;
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test("listPending: questions carry indices and the current selection, scoped to the chat", async () => {
  const m = new DialogManager();
  const ac = new AbortController();
  const { api } = makeApi();
  const p = m.ask(askPayload(MULTI_Q), ctxFor(api, 3), ac.signal);
  await tick();

  const listed = m.listPending(3);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.shortId, 1);
  assert.deepEqual(listed[0]!.questions, [
    {
      index: 0,
      header: "Feats",
      question: "Which features?",
      multiSelect: true,
      options: [
        { index: 0, label: "f1", description: undefined },
        { index: 1, label: "f2", description: "second" },
        { index: 2, label: "f3", description: undefined },
      ],
      selected: [],
    },
  ]);
  assert.deepEqual(m.listPending(4), [], "another chat sees nothing");

  assert.deepEqual(m.resolve(3, 1, { action: "select", questionIndex: 0, optionIndex: 2 }), {
    ok: true,
    pending: [{ ...listed[0]!.questions[0], selected: [2] }],
  });
  assert.deepEqual(m.listPending(3)[0]!.questions[0]!.selected, [2]);

  m.cancelForChat(3);
  assert.equal((await p).behavior, "cancelled");
  assert.deepEqual(m.listPending(3), []);
});

test("resolve select: single question + single-select answers in one tap", async () => {
  const m = new DialogManager();
  const { api, edits } = makeApi();
  const p = m.ask(askPayload(ONE_Q), ctxFor(api), new AbortController().signal);
  await tick();

  assert.deepEqual(m.resolve(1, 1, { action: "select", questionIndex: 0, optionIndex: 1 }, api as never), { ok: true, result: "answered" });
  assert.deepEqual(await p, {
    behavior: "completed",
    result: {
      questions: [{ question: "Which language?", header: "Lang", multiSelect: false, options: [{ label: "TypeScript", description: "" }, { label: "Rust", description: "" }] }],
      answers: { "Which language?": "Rust" },
    },
  });
  assert.equal(edits.length, 1, "the Telegram message shows the outcome");
  assert.match(edits[0]!, /✅ Rust/);
});

test("resolve: multi-select toggles, single-select replaces; submit needs every question answered", async () => {
  const m = new DialogManager();
  const { api, marks } = makeApi();
  // One multi-select question + one single-select question: both accumulate.
  const p = m.ask(askPayload([...MULTI_Q, ...TWO_Q.slice(1)]), ctxFor(api), new AbortController().signal);
  await tick();

  const sel = (questionIndex: number, optionIndex: number) =>
    m.resolve(1, 1, { action: "select", questionIndex, optionIndex }, api as never).pending!;
  const selected = (qs: ReturnType<typeof sel>) => qs.map((q) => q.selected);

  assert.deepEqual(selected(sel(0, 2)), [[2], []]);
  assert.deepEqual(selected(sel(0, 0)), [[0, 2], []], "multi-select accumulates, sorted");
  assert.deepEqual(selected(sel(0, 2)), [[0], []], "multi-select toggles off");
  // Second question still unanswered → submit is refused, the dialog stays open.
  assert.deepEqual(m.resolve(1, 1, { action: "submit" }), { ok: false, error: "还有问题未作答" });
  assert.equal(m.listPending(1).length, 1);
  assert.deepEqual(selected(sel(1, 1)), [[0], [1]]);
  assert.deepEqual(selected(sel(1, 0)), [[0], [0]], "single-select replaces the pick");
  assert.equal(marks.length, 5, "each change re-renders the Telegram keyboard");

  // Deselect everything in the first question → unanswered again.
  assert.deepEqual(selected(sel(0, 0)), [[], [0]]);
  assert.deepEqual(m.resolve(1, 1, { action: "submit" }), { ok: false, error: "还有问题未作答" });
  assert.deepEqual(selected(sel(0, 1)), [[1], [0]]);
  assert.deepEqual(selected(sel(0, 0)), [[0, 1], [0]]);
  assert.deepEqual(m.resolve(1, 1, { action: "submit" }, api as never), { ok: true, result: "answered" });
  const res = (await p) as { behavior: string; result: { answers: Record<string, string> } };
  assert.equal(res.behavior, "completed");
  assert.deepEqual(res.result.answers, { "Which features?": "f1, f2", "Second?": "b1" });
});

test("resolve: submit before any answer is rejected and the dialog stays open", async () => {
  const m = new DialogManager();
  const { api } = makeApi();
  const p = m.ask(askPayload(TWO_Q), ctxFor(api), new AbortController().signal);
  await tick();
  assert.deepEqual(m.resolve(1, 1, { action: "submit" }), { ok: false, error: "还有问题未作答" });
  assert.equal(m.listPending(1).length, 1);
  m.cancelForChat(1);
  await p;
});

test("resolve cancel settles the dialog as cancelled", async () => {
  const m = new DialogManager();
  const { api } = makeApi();
  const p = m.ask(askPayload(TWO_Q), ctxFor(api), new AbortController().signal);
  await tick();
  assert.deepEqual(m.resolve(1, 1, { action: "cancel" }), { ok: true, result: "cancelled" });
  assert.deepEqual(await p, { behavior: "cancelled" });
  assert.deepEqual(m.listPending(1), []);
});

test("resolve text: freeform answer without arming a Telegram text capture", async () => {
  const m = new DialogManager();
  const { api, edits } = makeApi();
  const p = m.ask(askPayload(ONE_Q), ctxFor(api), new AbortController().signal);
  await tick();
  assert.deepEqual(m.resolve(1, 1, { action: "text", text: "  use Go instead " }, api as never), { ok: true, result: "answered" });
  assert.deepEqual(await p, {
    behavior: "completed",
    result: { questions: [{ question: "Which language?", header: "Lang", multiSelect: false, options: [{ label: "TypeScript", description: "" }, { label: "Rust", description: "" }] }], answers: {}, response: "use Go instead" },
  });
  assert.match(edits[0]!, /✍️ 已回复/);

  // Blank text is not an answer: the dialog stays open.
  const m2 = new DialogManager();
  const p2 = m2.ask(askPayload(ONE_Q), ctxFor(api), new AbortController().signal);
  await tick();
  assert.deepEqual(m2.resolve(1, 1, { action: "text", text: "   " }), { ok: false, error: "text is required" });
  assert.equal(m2.listPending(1).length, 1);
  m2.cancelForChat(1);
  await p2;
});

test("resolve: unknown shortId / other chat's dialog / invalid option", async () => {
  const m = new DialogManager();
  const { api } = makeApi();
  const ac = new AbortController();
  const p = m.ask(askPayload(TWO_Q), ctxFor(api, 1), ac.signal);
  await tick();
  assert.deepEqual(m.resolve(1, 999, { action: "cancel" }), { ok: false, error: "not found" });
  assert.deepEqual(m.resolve(2, 1, { action: "cancel" }), { ok: false, error: "not found" });
  assert.deepEqual(m.resolve(1, 1, { action: "select", questionIndex: 0, optionIndex: 9 }), { ok: false, error: "invalid option" });
  assert.deepEqual(m.resolve(1, 1, { action: "select", questionIndex: 7, optionIndex: 0 }), { ok: false, error: "invalid option" });
  assert.equal(m.listPending(1).length, 1, "still pending");
  ac.abort();
  await p;
});

test("resolve without an api (or before the message landed) never touches Telegram", async () => {
  const m = new DialogManager();
  // sendMessage never resolves, so messageId stays unset for the whole test.
  const api = { sendMessage: () => new Promise<never>(() => {}), editMessageReplyMarkup: async () => { throw new Error("must not be called"); } };
  const p = m.ask(askPayload(MULTI_Q), ctxFor(api, 1), new AbortController().signal);
  await tick();
  const r = m.resolve(1, 1, { action: "select", questionIndex: 0, optionIndex: 1, }, undefined);
  assert.equal(r.ok, true);
  assert.deepEqual(r.pending![0]!.selected, [1]);
  assert.deepEqual(m.resolve(1, 1, { action: "submit" }, undefined), { ok: true, result: "answered" });
  assert.equal((await p).behavior, "completed");
});

test("a selection made while the prompt is in flight shows up on the Telegram message", async () => {
  const m = new DialogManager();
  const { api, marks } = makeApi();
  const p = m.ask(askPayload(MULTI_Q), ctxFor(api, 1), new AbortController().signal);
  // No await before resolving: the send has not completed yet.
  m.resolve(1, 1, { action: "select", questionIndex: 0, optionIndex: 0 }, api as never);
  assert.equal(marks.length, 0, "nothing to re-render before the message exists");
  await tick();
  assert.equal(marks.length, 1, "the landed message is refreshed with the new selection");
  m.cancelForChat(1);
  await p;
});
