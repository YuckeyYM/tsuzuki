// One reply, from the person's message to the answer, with the tidying up in between.
import * as C from './continuity.js';
import * as M from './memory.js';
import * as P from './picture.js';
import { engineFor, PAINTERS } from './engines.js';

const part = (chat) => chat.parts[chat.parts.length - 1];

// The notes from earlier chats. app.js fills this list and keeps it.
export const notes = [];
C.useMemory((chat) => M.memoryBlock(notes, part(chat).noteIds, chat.kind));

/** Chooses the notes once for each part, so the start of the prompt stays the same and the phone needn't reread it. */
function pickNotes(chat, ctx) {
  const p = part(chat);
  if (p.noteIds || chat.noMemory) return;
  const about = [p.summary, ...C.liveMessages(chat).slice(-4).map((m) => m.content)].join('\n');
  p.noteIds = M.chooseNotes(notes, chat.kind, about, Math.min(1500, Math.floor(ctx * 0.1)));
}

const unread = (chat) => chat.parts.flatMap((p) => p.messages).filter((m) => m.role === 'user' && !m.noted);
export const newSince = (chat) => unread(chat).length;

/** Reads what the person said since last time and keeps what is worth keeping. The chat's own model does it. */
export async function takeNotes(chat, { signal } = {}) {
  const fresh = unread(chat);
  if (!fresh.length || chat.noMemory) return [];
  const e = engineFor(chat);
  let said = fresh.map((m) => m.content).join('\n');
  const room = Math.floor(e.ctx() * 0.45);
  while ((await e.count(said)) > room) said = said.slice(Math.ceil(said.length * 0.2)); // the newest part matters most
  const known = M.allowed(notes, chat.kind).sort((a, b) => b.updated - a.updated).slice(0, chat.kind === 'phone' ? 5 : 25);
  const r = await e.chat(chat, { messages: M.notePrompt(said, known), maxTokens: chat.kind === 'cloud' ? 1200 : 140, temperature: 0.1, signal });
  let found = M.parseNotes(r.text, said);
  if (!found.length && chat.kind === 'phone') found = M.ownStatements(said);
  fresh.forEach((m) => { m.noted = true; });
  return M.mergeNotes(notes, found, chat.kind);
}

/** Adds the next part to the chat, using the chat's own model. */
export async function carryOn(chat, { signal, onProgress } = {}) {
  const e = engineFor(chat);
  const next = await C.makeNextPart(chat, {
    ctx: e.ctx(), count: e.count, quotes: chat.kind === 'phone', onProgress,
    generate: async (messages, max) => {
      const r = await e.chat(chat, { messages, maxTokens: chat.kind === 'cloud' ? max * 4 : max, temperature: 0.2, signal });
      return r.finish === 'loop' ? '' : r.text; // a summary that went in circles is worse than none
    },
  });
  if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
  chat.parts.push(next);
  pickNotes(chat, e.ctx());
  return next;
}

export async function measure(chat) {
  const e = engineFor(chat);
  const tokens = await C.countMessages(C.buildMessages(chat), e.count);
  return { tokens, ctx: e.ctx(), pressure: C.pressure(tokens, e.ctx()) };
}

/** Plans a silhouette picture for one answer: its most iconic moment with a person, or `steps`. The chat's own model does it, so a phone chat stays on the phone. With `by` an image model on OpenRouter draws it; if that fails, the error carries the same moment as the app's own `scene`. */
export async function planPicture(chat, m, opts, { signal, status = () => {}, steps = false, by = '' } = {}) {
  if (by && chat.kind !== 'cloud') throw new Error('A phone chat never goes to OpenRouter.');
  await P.load();
  const before = (l) => l.slice(0, l.indexOf(m) + 1);
  const e = engineFor(chat), cloudy = chat.kind === 'cloud', all = chat.parts.flatMap((p) => p.messages);
  const young = P.mayBeYoung([chat.system, ...before(all).slice(-12).map((x) => x.content)].join('\n')); // then nothing romantic is drawn
  if (!steps && !cloudy) return P.sceneFromText(m.content); // the small phone models can't choose from lists, so the app looks for words itself
  await e.ready(chat, opts, status);
  status('Planning the picture…');
  const question = all.slice(0, all.indexOf(m)).reverse().find((x) => x.role === 'user')?.content || '';
  // A model with a wide memory reads the whole answer, the whole setup and a long stretch of the chat before
  // it; a narrow one gets about what it got before. The twelve messages the app checks for a minor are the
  // ceiling for the story: the window below is those same twelve, less the answer itself.
  const wide = e.ctx() >= 32768;
  let text = m.content;
  const room = P.roomFor(e.ctx(), cloudy);
  while ((await e.count(text)) > room) text = text.slice(0, Math.floor(text.length * 0.8)); // the start says what it is about
  // How old the people are is often said once, early, and never again, so the model that answers ADULTS is
  // shown the messages before this answer as well, not this answer alone. Every one of them is already
  // inside the twelve messages the app checks for a minor just above, so a story that hints at one still
  // sets `young` whatever the model answers; the window can only add grown-up evidence, never remove it.
  const story = before(all).slice(wide ? -12 : -7, -1).map((x) => `${x.role === 'user' ? 'You' : 'The model'}: ${String(x.content).slice(0, wide ? 800 : 300)}`).join('\n');
  const messages = steps ? P.askFor(question, text, !cloudy) : P.askScene(text, String(chat.system || '').slice(0, wide ? 8000 : 1200), !!by, story);
  let plan = null;
  for (let go = 0; go < 2 && !plan; go++) { // models that think first need the room
    const r = await e.chat(chat, { messages, maxTokens: cloudy ? 3000 : 160, temperature: go || m.picture ? 0.8 : 0.3, signal });
    const said = r.text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '');
    plan = steps ? P.readPlan(said, !cloudy) : by ? P.readFlux(said, young) : P.readScene(said, young);
    if (!cloudy) { plan = P.onlyFrom(plan, m.content); break; }
  }
  if (by) {
    const name = PAINTERS[by].name;
    if (!plan) throw new Error(`The chat's model wrote no scene that I can read, so nothing went to ${name}. Try again.`);
    signal?.throwIfAborted(); status(`${name} is drawing…`);
    let got; try { got = await e.image(chat, plan.prompt, by, { signal }); } catch (x) { x.scene = plan.scene; throw x; }
    // `adults`, `young` and `held` come along, so the app can say why the two only talk; `drift` is the
    // sentence the model wrote that was not sent, so it can say why the artist was told something else.
    const seen = plan.scene;
    return { kind: 'flux', by, img: await P.toSilhouette(got.b64, got.type), title: seen.title, told: plan.told, cost: got.cost, adults: seen.adults, young: seen.young, ...(seen.held ? { held: seen.held } : {}), ...(plan.drift ? { drift: plan.drift } : {}) };
  }
  if (!plan && !steps) plan = P.sceneFromText(m.content);
  if (!plan && !cloudy) plan = P.planFromText(m.content);
  if (!plan) throw new Error("I found no picture for this answer. Try another answer or another model.");
  return plan;
}

/**
 * Answers the last user message. `hooks`: status(text), text(full), thinking(), carried(part)
 * Resolves to the new assistant message, already in the chat.
 */
export async function reply(chat, opts, hooks, signal, id = C.newId()) {
  const e = engineFor(chat);
  await e.ready(chat, opts, hooks.status);
  pickNotes(chat, e.ctx());
  const tidy = async () => {
    hooks.status('Making room: summing up the earlier part…');
    hooks.carried(await carryOn(chat, { signal, onProgress: (i, n) => n > 1 && i < n && hooks.status(`Making room: summing up, step ${i + 1} of ${n}…`) }));
  };
  if ((await measure(chat)).pressure === 'must') await tidy();

  const ask = async () => {
    hooks.status('');
    const messages = C.buildMessages(chat);
    const before = await C.countMessages(messages, async (t) => C.estimateTokens(t));
    const r = await e.chat(chat, {
      messages, signal, temperature: opts.temperature ?? 0.7,
      maxTokens: chat.kind === 'cloud' ? 4096 : C.replyRoom(e.ctx()), onText: hooks.text, onThinking: hooks.thinking,
    });
    // Learn how many tokens this model really uses, so the next estimate is closer.
    if (chat.kind === 'cloud' && r.usage?.prompt_tokens > 50) chat.cal = Math.min(2.5, Math.max(0.5, r.usage.prompt_tokens / before));
    return r;
  };
  let r;
  try { r = await ask(); }
  catch (err) {
    if (err.name === 'AbortError' || !(err.overflow || /context|kv.?cache|exceed/i.test(err.message))) throw err;
    await tidy(); // the estimate was off: make room and try once more
    r = await ask();
  }
  const text = r.text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim();
  if (!text) throw new Error(r.finish === 'length' ? 'The model used all its room for thinking and wrote no answer. Try again or pick another model.' : 'The model gave an empty answer. Try again.');
  const m = { id, role: 'assistant', content: text, at: Date.now(), cut: r.finish === 'length', looped: r.finish === 'loop' || undefined, speed: Math.round(r.speed * 10) / 10 || undefined };
  part(chat).messages.push(m);
  return m;
}
