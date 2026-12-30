import * as C from './continuity.js';
import * as S from './store.js';
import { render, stripFrontMatter } from './text.js';
import { PHONE_MODELS, PAINTERS, TOO_BIG, phone, cloud, engineFor, fastBuild } from './engines.js';
import * as M from './memory.js';
import { reply, carryOn, measure, takeNotes, newSince, notes, planPicture } from './session.js';
import * as V from './voice.js';
import * as K from './kokoro.js';
import * as L from './lock.js';
import * as P from './picture.js';

const VERSION = '0.16'; // on every screen. 0.16 goes with tsuzuki-16 in sw.js: raise both together

// ----------------------------------------------------------------- helpers
const $ = (id) => document.getElementById(id);
function h(sel, props, ...kids) {
  const [tag, ...cls] = sel.split('.');
  const e = document.createElement(tag || 'div');
  if (cls.length) e.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'html') e.innerHTML = v; // only ever render() or P.draw() output, or the icons below
    else if (k in e && k !== 'list') e[k] = v; else e.setAttribute(k, v);
  }
  e.append(...kids.flat().filter((x) => x != null && x !== false));
  return e;
}
const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const I = {
  phone: svg('<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/>'),
  cloud: svg('<path d="M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 9.5 4.3 4.3 0 0 1 17.5 18z"/>'),
  back: svg('<path d="M15 5l-7 7 7 7"/>'), gear: svg('<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>'),
  send: svg('<path d="M12 19V5M6 11l6-6 6 6"/>'), stop: svg('<rect x="7" y="7" width="10" height="10" rx="1.5"/>'),
  shut: svg('<rect x="5" y="11" width="14" height="9.5" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  more: svg('<path d="M5 12h.01M12 12h.01M19 12h.01"/>'), note: svg('<path d="M6 3h9l4 4v14H6zM9 12h7M9 16h5"/>'),
  bin: svg('<path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10.5 11v5M13.5 11v5"/>'),
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>'),
  loud: svg('<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="M15.5 9.5a3.5 3.5 0 0 1 0 5M18 7a7 7 0 0 1 0 10"/>'),
  hush: svg('<path d="M4 9.5v5h3.5L12 18V6L7.5 9.5z"/><path d="M16 10l4 4M20 10l-4 4"/>'),
};
const icon = (k) => h('span', { html: I[k], ariaHidden: 'true' });
const mb = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.round(n / 1e6) + ' MB');
let toastT;
function toast(t) { $('toast').textContent = t; $('toast').classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => $('toast').classList.remove('on'), 2600); }
const fail = (e) => { if (e?.name !== 'AbortError') toast(e?.message || String(e)); };

// ------------------------------------------------------------------- state
const DEFAULTS = { key: '', zdr: true, phoneCtx: 4096, cloudCtx: 32768, gpu: true, last: null, recentCloud: [], draft: null, seeded: false, memory: true,
  speak: false, rate: 1, voiceEn: '', voiceJa: '', voiceOk: false, tts: '', ttsEn: '', ttsJa: '', lock: false, lockKey: '', lockUser: '' };
let set = { ...DEFAULTS }, chats = [], prompts = [], view = { name: 'home' };
const jobs = new Map();       // chat id -> { status, text, ac }
let queue = Promise.resolve(); // one model call at a time, over all chats
const downloads = new Map();  // url -> { name, loaded, total, ac }

const saveSet = () => S.put('settings', 'main', set);
// A deleted chat stays deleted, also when its answer was still being written.
const alive = (c) => chats.some((x) => x.id === c.id);
const saveChat = async (c) => { if (!alive(c)) return; c.updated = Date.now(); await S.put('chats', c.id, c); };
async function deleteChat(c) {
  if (!confirm(`Delete “${c.title || 'New chat'}” for good? What the app noted from it stays in Memory.`)) return;
  chats = chats.filter((x) => x.id !== c.id);
  jobs.get(c.id)?.ac.abort();
  await S.del('chats', c.id).catch(fail);
  go('home'); toast('Chat deleted');
}
const savePrompt = (p) => { p.updated = Date.now(); return S.put('prompts', p.id, p); };
const saveNote = (n) => S.put('notes', n.id, n);
const part = (c) => c.parts[c.parts.length - 1];
const messages = (c) => c.parts.flatMap((p) => p.messages);
const opts = (c) => ({ phoneCtx: set.phoneCtx, cloudCtx: set.cloudCtx, gpu: set.gpu,
  temperature: c.kind === 'phone' ? PHONE_MODELS.find((m) => c.model.id.includes(m.repo))?.temp ?? 0.6 : 0.7 });

const STARTERS = [
  ['English conversation partner', 'You are my friendly English conversation partner. Talk with me in natural American English, two or three sentences at a time.\n\nIf my last message has a grammar mistake, first show the corrected sentence in one line. Then answer and ask me one question.'],
  ['Short, clear answers', 'Answer in at most three short sentences. Say so when you are not sure. Do not repeat my question.'],
  ['日本語で要点だけ', '日本語で答えてください。最初の一文で結論を書き、そのあとに理由を短く書いてください。わからないことは「わかりません」と書いてください。'],
];
const LINES = ['Answer in English.', '日本語で答えてください。', 'Keep every answer under three sentences.', 'Correct my English before you answer.', 'Ask me one question at a time.', 'Say so when you are not sure.', 'Use simple words.'];

// ------------------------------------------------------------------ screen
let paint = () => {};
function go(name, extra = {}) { V.stopSpeaking(); view = { name, ...extra }; closeSheet(); draw(); }
// At the bottom, because the iPhone blurs the top edge of the screen.
const verLine = () => h('p.ver', {}, 'Tsuzuki ' + VERSION);
/** A new version is ready: show it as soon as nothing can be lost, which is on the list of chats. */
let newer = false;
function freshen() {
  if (newer && view.name === 'home' && !sheetEl && !jobs.size && !downloads.size && !kokoroJob) { newer = false; location.reload(); }
}
function draw() { mic?.cancel(); mic = null; paint = () => {}; const v = VIEWS[view.name](); v.append(verLine()); $('app').replaceChildren(v); view.ready?.(); freshen(); }
let sheetEl = null;
function closeSheet() { sheetEl?.remove(); sheetEl = null; }
function sheet(title, body, extra) {
  closeSheet();
  sheetEl = h('div.sheet-wrap', { onclick: (e) => e.target === sheetEl && closeSheet() },
    h('div.sheet', { role: 'dialog', ariaModal: 'true', ariaLabel: title },
      h('div.bar', {}, h('span.tap'), h('h1', {}, title), h('button.tap.strong', { onclick: closeSheet }, 'Done')), extra, h('div.scroll', {}, body), verLine()));
  $('layer').append(sheetEl);
}
const row = ({ dot, title, sub, right, onclick, danger }) => h(onclick ? 'button.row' : 'div.row', { onclick },
  dot && h('span.dot.' + dot, { html: I[dot] }), h('span.main', {}, h('b' + (danger ? '.danger' : ''), {}, title), sub && h('span.sub', {}, sub)), right);
const group = (...rows) => h('div.group', {}, rows);
const lab = (t) => h('p.lab', {}, t);

// Keeps the message box above the keyboard: iOS moves the page instead of resizing it.
function fitScreen() {
  const v = window.visualViewport; if (!v) return;
  document.documentElement.style.setProperty('--h', v.height + 'px');
  for (const e of [$('app'), sheetEl]) if (e) e.style.transform = v.offsetTop ? `translateY(${v.offsetTop}px)` : '';
  document.body.classList.toggle('kb', window.innerHeight - v.height > 120);
}
window.visualViewport?.addEventListener('resize', fitScreen);
window.visualViewport?.addEventListener('scroll', fitScreen);

// ------------------------------------------------------------------- voice
let mic = null; // the voice typing that is listening now
const KOKORO = 'kokoro:'; // set.voiceEn is 'kokoro:af_heart' for a downloaded voice, else the name of a phone voice
const phoneRead = (text, more) => {
  const v = set.voiceEn.startsWith(KOKORO) && set.voiceEn.slice(KOKORO.length), rate = set.rate;
  return V.speak(text, { rate, voiceEn: set.voiceEn, voiceJa: set.voiceJa, natural: v ? (t) => K.say(t, v, rate) : null,
    onTrouble: (e) => toast(e.message + ' The phone voice reads it instead.'), ...more }).catch(fail);
};
let kokoroJob = null; // { loaded, total, ac } while it downloads
let voiceLook = null; // draws the voice settings again, for when a download ends
// A phone chat never sends its text out, not even to be read aloud.
const cloudReads = (c) => c.kind === 'cloud' && !!set.tts && !!set.key && V.canPlay;
const kokoroReads = (c) => !cloudReads(c) && set.voiceEn.startsWith(KOKORO);
/** Gets the voice ready while the model still thinks about its answer. */
function warmVoice(c) {
  if (cloudReads(c)) V.cloudVoices().catch(() => {}); // the public list says which sound format the voice has
  else if (kokoroReads(c) && c.kind === 'cloud') K.warm();
}
/** Reads a message. Its content may be a V.growing() text that is still being written. */
const readOut = (c, m, tap = false) => {
  if (tap) V.stopSpeaking(); // so a silent one is over, and this tap gets a fresh way out for the sound
  V.unlock(tap);
  const phoneVoices = (text = m.content) => phoneRead(text, { id: m.id, localOnly: c.kind === 'phone' });
  if (!cloudReads(c)) return phoneVoices();
  V.speakCloud(m.content, { id: m.id, key: set.key, model: set.tts, voiceEn: set.ttsEn, voiceJa: set.ttsJa, rate: set.rate, zdr: set.zdr })
    .catch((e) => { toast(e.message + (e.played ? ' The phone reads the rest.' : ' The phone reads it instead.')); phoneVoices(e.rest); });
};
/** The language voice typing listens for: the chat's own choice, or the language of the chat so far. */
function heardLang(c) {
  if (c.voiceLang) return c.voiceLang;
  const said = [...messages(c)].reverse().find((m) => m.role === 'assistant')?.content || c.system;
  if (said) return C.languageOf(said) === 'ja' ? 'ja-JP' : 'en-US';
  return (navigator.language || '').startsWith('ja') ? 'ja-JP' : 'en-US';
}
function voiceFirst(then) {
  sheet('Voice typing', h('div.stack', {},
    h('p', {}, 'Tap the microphone and speak. Your words appear in the message box, and nothing is sent until you tap Send. It stops after a short pause, or when you tap the microphone again.'),
    h('p.sub', {}, "To turn your voice into text, the browser may send the sound to its maker (Apple, in Safari). That is true in phone chats too. If you'd rather it didn't, use the microphone on the keyboard instead."),
    h('button.primary', { onclick: () => { set.voiceOk = true; saveSet(); closeSheet(); then(); } }, 'Use voice typing'),
    h('button.quiet', { onclick: closeSheet }, 'Not now')));
}
V.onSpeaking(() => { if (view.name === 'chat') paint(view.id, true); });
V.onVoices(() => { if (view.name === 'settings' && !sheetEl) draw(); });
addEventListener('visibilitychange', () => { if (document.hidden) { mic?.cancel(); V.stopSpeaking(); } });

// ------------------------------------------------------------------- lock
// It lies over the app instead of replacing it, so what you were writing is still there afterwards.
let cover = null, locked = false, leftAt = 0;
function hideApp() {
  if (!cover) { document.activeElement?.blur?.(); cover = h('div.cover', { role: 'dialog', ariaModal: 'true', ariaLabel: 'Tsuzuki is locked' }); document.body.append(cover); document.body.classList.add('covered'); }
  cover.replaceChildren(h('span.shut', { html: I.shut }), h('h2.big', {}, 'Tsuzuki'));
}
function showApp() { locked = false; cover?.remove(); cover = null; document.body.classList.remove('covered'); }
function lockApp() {
  locked = true; hideApp();
  const note = h('p.sub', { role: 'status' });
  const open = h('button.primary', { onclick: async () => {
    open.disabled = true; note.textContent = '';
    try { await L.check(set.lockKey); showApp(); } catch (e) { note.textContent = e.message; } finally { open.disabled = false; }
  } }, 'Unlock');
  cover.append(h('div.stack', {}, open, note, h('button.quiet', { onclick: cantOpen }, "I can't unlock it")), verLine());
}
function cantOpen() {
  hideApp();
  const note = h('p.sub', { role: 'status' });
  cover.append(h('div.stack', {}, h('p', {}, 'Face ID needs the passkey “Tsuzuki lock” in the Passwords app of this phone. Without it, the only way in is to start again with an empty app.'),
    h('button.primary', { onclick: lockApp }, 'Back'),
    h('button.quiet.danger', { onclick: async () => {
      if (!confirm('Delete all chats, system prompts, notes and your OpenRouter key from this phone for good? Only a backup file can bring the chats back.')) return;
      for (const j of jobs.values()) j.ac.abort();
      chats = [];
      try { await S.wipe(); location.reload(); } catch (e) { note.textContent = "It didn't work: " + (e?.message || e); }
    } }, 'Delete everything and start again'), note), verLine());
}
addEventListener('visibilitychange', () => {
  if (!set.lock || locked) return;
  if (document.hidden) { leftAt = Date.now(); hideApp(); } // also hides the chat in the app switcher
  else if (L.tooLong(leftAt, Date.now())) lockApp(); else showApp();
});
/** Turns the lock on only after it opened once, so nobody gets locked out by a passkey that doesn't work. */
async function lockOn(done) {
  let made;
  try { made = await L.create(set.lockUser); } catch (e) { fail(e); return done(); }
  set.lockUser = made.user; await saveSet(); // stopping halfway leaves no spare passkey: the next try replaces it
  const note = h('p.sub', { role: 'status' });
  sheet('Lock with Face ID', h('div.stack', {}, h('p', {}, 'One more time, to make sure that it opens. After this, the lock is on.'),
    h('button.primary', { onclick: async () => {
      try { await L.check(made.key); } catch (e) { note.textContent = e.message; return; }
      set.lock = true; set.lockKey = made.key; await saveSet(); closeSheet(); done(); toast('The lock is on.');
    } }, 'Try Face ID'), note));
  done();
}

const VIEWS = {};

// -------------------------------------------------------------------- home
VIEWS.home = () => {
  const list = [...chats].sort((a, b) => b.updated - a.updated);
  return h('div.view', {},
    h('div.bar', {}, h('button.tap', { onclick: () => go('prompts') }, 'Prompts'), h('button.tap', { onclick: () => go('memory') }, 'Memory'), h('h1', {}, ''), h('button.tap', { ariaLabel: 'Settings', html: I.gear, onclick: () => go('settings') })),
    h('div.scroll', {},
      h('h2.big', {}, 'Chats'),
      voiceNote && h('div.err', {}, voiceNote, h('button.quiet', { onclick: () => { voiceNote = ''; draw(); } }, 'OK')),
      crashNote && h('div.err', {}, crashNote, h('button.quiet', { onclick: () => { crashNote = ''; models('phone'); draw(); } }, 'See smaller models')),
      list.length ? group(...list.map((c) => h('div.withbin', {}, row({
        dot: c.kind, title: c.title || 'New chat', onclick: () => go('chat', { id: c.id }),
        sub: `${c.kind === 'phone' ? 'On this phone' : 'OpenRouter'} · ${c.model?.name || 'no model yet'}${c.parts.length > 1 ? ` · ${c.parts.length} parts` : ''}` }),
        h('button.tap.bin', { ariaLabel: `Delete ${c.title || 'New chat'}`, html: I.bin, onclick: () => deleteChat(c) }))))
        : h('p.sub', {}, 'Each chat runs either on this phone or through OpenRouter. You choose when you start it. Long chats sum themselves up and carry on.')),
    h('div.composer', {}, h('button.primary', { onclick: () => startChat() }, 'New chat')));
};

async function startChat(prompt) {
  const last = set.last || { kind: 'phone', model: null };
  const p = prompt || prompts.find((x) => x.id === last.promptId);
  const c = { id: C.newId(), title: '', kind: last.kind, model: last.model, system: p?.text || '', promptId: p?.id || null, promptName: p?.name || '', parts: [C.newPart()], noMemory: !set.memory, created: Date.now(), updated: Date.now() };
  if (c.kind === 'phone' && c.model && !(await phone.downloaded().catch(() => [])).some((m) => m.url === c.model.id)) c.model = null;
  chats.push(c);
  go('chat', { id: c.id });
}

// -------------------------------------------------------------------- chat
VIEWS.chat = () => {
  const c = chats.find((x) => x.id === view.id);
  if (!c) return VIEWS.home();
  const log = h('div.log');
  const box = h('textarea', { rows: 1, placeholder: 'Message', value: c.unsent || '', ariaLabel: 'Message', enterKeyHint: 'enter' });
  const send = h('button.send' + (c.kind === 'cloud' ? '.c' : ''), { onclick: () => (jobs.has(c.id) ? jobs.get(c.id).ac.abort() : submit()) });
  const meter = h('i');
  const where = h('div'), top = h('h1');
  const grow = () => { box.style.height = 'auto'; box.style.height = Math.min(box.scrollHeight + 2, innerHeight * 0.38) + 'px'; };
  box.addEventListener('input', () => { mic?.cancel(); grow(); c.unsent = box.value; buttons(); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(); });
  const buttons = () => {
    const busy = jobs.has(c.id);
    send.innerHTML = busy ? I.stop : I.send;
    send.ariaLabel = busy ? 'Stop' : 'Send';
    send.disabled = !busy && !box.value.trim();
  };
  const micB = h('button.mic', { onclick: () => (mic ? mic.stop() : startMic()) });
  const micLook = () => {
    const on = !!mic;
    micB.classList.toggle('on', on); micB.innerHTML = I.mic;
    micB.ariaLabel = on ? 'Stop voice typing' : 'Voice typing'; micB.ariaPressed = String(on);
    box.placeholder = on ? 'Listening…' : 'Message';
  };
  const startMic = () => {
    if (!V.canListen) return toast("Voice typing doesn't work in this browser. Tap the message box and use the microphone on the keyboard.");
    if (!set.voiceOk) return voiceFirst(startMic);
    const before = box.value;
    let me = null, ended = false;
    me = V.listen({ lang: heardLang(c),
      onText: (t) => { box.value = c.unsent = V.addTo(before, t); grow(); buttons(); },
      onEnd: (problem) => { ended = true; if (mic === me) mic = null; micLook(); if (problem) toast(problem); } });
    mic = ended ? null : me; micLook();
  };
  const spk = h('button.tap', { onclick: () => {
    set.speak = !set.speak; saveSet();
    if (set.speak) { V.unlock(true); toast('New answers will be read aloud.'); } else { V.stopSpeaking(); toast('Answers will not be read aloud.'); }
    spkLook(); } });
  const spkLook = () => { spk.innerHTML = set.speak ? I.loud : I.hush; spk.ariaLabel = 'Read answers aloud'; spk.ariaPressed = String(set.speak); };
  spkLook();
  const submit = () => {
    mic?.cancel();
    const t = box.value.trim(); if (!t || jobs.has(c.id)) return;
    if (!c.model) { models(c.kind, c); return; }
    if (c.kind === 'cloud' && !set.key) { go('settings'); toast('Add your OpenRouter key first.'); return; }
    V.stopSpeaking(); box.value = c.unsent = ''; grow();
    part(c).messages.push({ id: C.newId(), role: 'user', content: t, at: Date.now() });
    if (!c.title) c.title = t.replace(/\s+/g, ' ').slice(0, 48);
    set.last = { kind: c.kind, model: c.model, promptId: c.promptId }; saveSet();
    c.error = null; saveChat(c); answer(c); full(true);
  };
  const act = (t, fn, on) => h('button' + (on ? '.on' : ''), { onclick: fn }, t);
  const drop = (id) => { for (const p of c.parts) { p.messages = p.messages.filter((m) => m.id !== id); p.carry = p.carry.filter((x) => x !== id); } };
  const bubble = (m, isLast) => {
    const inPart = part(c).messages.includes(m), idle = !jobs.has(c.id);
    return h('div.msg.' + m.role, {},
      m.role === 'user' ? h('div.bub', {}, m.content) : h('div.bub', { html: render(m.content) }),
      m.picture && pictureBox(m),
      m.looped && h('p.sub', {}, 'I stopped the model here, because it was repeating itself.'),
      h('div.acts', {},
        V.canSpeak && m.role === 'assistant' && (V.speakingId() === m.id
          ? act('Stop', () => V.stopSpeaking(), true) : act('Listen', () => readOut(c, m, true))),
        act('Copy', () => navigator.clipboard.writeText(m.content).then(() => toast('Copied'), () => toast("Safari didn't allow copying."))),
        idle && m.role === 'assistant' && !m.picture && act('Picture', () => { makePicture(c, m); full(true); }),
        act(m.pinned ? 'Pinned' : 'Pin', () => { m.pinned = !m.pinned; saveChat(c); full(); toast(m.pinned ? 'The model keeps this word for word.' : 'Unpinned'); }, m.pinned),
        idle && inPart && m.role === 'user' && act('Edit', () => {
          const ms = part(c).messages; ms.splice(ms.indexOf(m)); box.value = c.unsent = m.content; saveChat(c); full(); grow(); box.focus(); }),
        idle && isLast && m.role === 'assistant' && inPart && act('Try again', () => { drop(m.id); saveChat(c); answer(c); full(true); }),
        idle && isLast && m.cut && act('Go on', () => { box.value = c.kind === 'phone' && C.languageOf(m.content) === 'ja' ? '続けてください。' : 'Please go on.'; submit(); })));
  };
  const pictureBox = (m) => {
    const box = h('figure.pic', { id: 'pic-' + m.id });
    const fill = () => {
      const s = P.draw(m.picture), how = m.picture.kind === 'flux' ? painter(m.picture) : m.picture.kind === 'scene' ? 'scene' : 'steps', by = PAINTERS[how];
      box.replaceChildren(...[s ? h('div', { html: s }) : h('p.sub', {}, "This picture can't be shown."), h('div.acts', {},
        s && act('Save picture', () => savePicture(m.picture)),
        !jobs.has(c.id) && act('Draw again', () => { makePicture(c, m, how); full(true); }),
        !jobs.has(c.id) && act(how === 'scene' ? 'As steps' : by ? 'Built-in picture' : 'As a scene', () => { makePicture(c, m, how === 'scene' ? 'steps' : 'scene'); full(true); }),
        !jobs.has(c.id) && c.kind === 'cloud' && how !== 'steps' && act('Image model', () => askPainter((k) => { makePicture(c, m, k); full(true); })),
        act('Remove', () => { m.picture = null; notDrawn.delete(m.id); saveChat(c); full(); })),
        notDrawn.has(m.id) && h('p.sub.why', { role: 'status' }, `${notDrawn.get(m.id)} ${by ? 'This is the earlier one. Tap Built-in picture to have the app draw it.' : "This is the app's own picture."}`),
        // Say why a kiss or a hug came out as two people talking, instead of leaving it a mystery.
        m.picture.held && h('p.sub.why', { role: 'status' }, `The two were going to ${m.picture.held === 'hands' ? 'hold hands' : m.picture.held}, but ${m.picture.young ? "this chat's own words hint that someone may be under 18" : 'nothing in this chat says everyone is 18 or older'}, so they stand a step apart and talk.`),
        by && h('details.told', {}, h('summary', {}, `Drawn by ${by.name}${m.picture.cost > 0 ? ` for $${(+m.picture.cost).toFixed(3)}` : ''}`),
          h('p.sub', {}, `What ${by.who} got: ${String(m.picture.told || '').slice(0, 600)}`),
          // The model's own sentence is only used when it says the same moment as the lines it came with.
          m.picture.drift && h('p.sub', {}, `Its own sentence was not sent, because it named a different moment: ${String(m.picture.drift).slice(0, 300)}`),
          m.picture.adults !== undefined && h('p.sub', {}, `The chat's model answered ADULTS: ${m.picture.adults || '(nothing)'}`))].filter(Boolean));
    };
    if (P.ready()) fill(); else P.load().then(() => { fill(); if (nearEnd) log.scrollTop = log.scrollHeight; }, fail);
    return box;
  };
  let nearEnd = true;
  const joint = (p, i) => h('details.join' + (c.kind === 'cloud' ? '.c' : ''), {},
    h('summary', {}, `Part ${i + 1}: carried on with a summary`),
    h('div.stack', {},
      h('div.bub', { html: render(p.summary || 'No summary.') }),
      p.quotes.length ? h('div', {}, h('b', {}, 'In your own words'), h('div.bub', { html: render(p.quotes.map((q) => '- ' + q).join('\n')) })) : null,
      p.rough && h('p.sub', {}, 'The model struggled with this one, so check it.'),
      p === part(c) && h('button.quiet', { onclick: () => editSummary(c, p, full) }, 'Fix this summary')));
  let live = null;
  const full = (down) => {
    const atEnd = down || log.scrollHeight - log.scrollTop - log.clientHeight < 80, job = jobs.get(c.id);
    top.textContent = c.title || 'New chat';
    const fresh = !messages(c).length;
    where.replaceChildren(
      h('button.where.' + c.kind, { onclick: () => models(c.kind, c) }, icon(c.kind),
        h('span.main', {}, h('b', {}, c.kind === 'phone' ? 'On this phone' : 'OpenRouter: this chat leaves your phone'), h('span', {}, c.model?.name || 'Choose a model')), h('span', {}, 'Change')),
      h('button.promptrow', { onclick: () => (c.system ? go('edit', { chat: c.id }) : pickPrompt(c)) }, h('span.main', {}, c.system ? `System prompt: ${c.promptName || c.system}` : 'Add a system prompt'), h('span.sub', {}, c.system ? 'Edit' : 'Choose')));
    const ms = messages(c), lastM = ms[ms.length - 1];
    const nodes = c.parts.flatMap((p, i) => [i ? joint(p, i) : null, ...p.messages.map((m) => bubble(m, m === lastM))]);
    if (c.noted?.length && !job) nodes.push(h('div.noted', {}, h('b', {}, 'Noted'), ...c.noted.map((x) => h('span', {}, noteText(x.note))),
      h('button.tap', { onclick: async () => { for (const x of c.noted) await undoNote(x); c.noted = null; saveChat(c); full(); toast('Forgotten'); } }, 'Undo')));
    if (fresh) nodes.push(h('p.sub', {}, c.kind === 'phone' ? 'Everything you write here, summaries included, stays on this phone.' : 'What you write here goes to OpenRouter and the company that runs the model.'));
    live = job ? h('div.msg.assistant', {}, h('div.bub'), V.speakingId() === job.mid && h('div.acts', {}, act('Stop reading', () => V.stopSpeaking(), true))) : null;
    if (job) nodes.push(live, h('div.status'));
    if (!job && c.error) nodes.push(h('div.err', { role: 'alert' }, c.error, lastM?.role === 'user' ? h('button.quiet', { onclick: () => { c.error = null; answer(c); full(true); } }, 'Try again') : null));
    else if (!job && lastM?.role === 'user') nodes.push(h('button.quiet', { onclick: () => { answer(c); full(true); } }, 'Get the answer'));
    log.replaceChildren(...nodes.filter(Boolean));
    buttons(); tick();
    nearEnd = atEnd;
    if (atEnd) log.scrollTop = log.scrollHeight;
    if (drawn && !job) { const e = document.getElementById('pic-' + drawn); drawn = null; e?.scrollIntoView({ block: 'start' }); }
  };
  const tick = () => {
    const job = jobs.get(c.id);
    meter.style.transform = `scaleX(${Math.min(1, c.fill || 0)})`;
    if (!job || !live) return;
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    live.firstChild.innerHTML = render(job.text);
    const st = log.lastChild;
    if (st?.className === 'status') { st.textContent = job.status; st.hidden = !job.status; st.style.display = job.status ? '' : 'none'; }
    if (atEnd) log.scrollTop = log.scrollHeight;
  };
  let raf = 0;
  paint = (id, whole) => { if (id !== c.id) return; if (whole) full(); else if (!raf) raf = requestAnimationFrame(() => { raf = 0; tick(); }); };
  view.ready = () => { full(true); grow(); micLook(); };
  return h('div.view', {},
    h('div.bar', {}, h('button.tap', { ariaLabel: 'Back to chats', html: I.back, onclick: () => leave(c) }), top, V.canSpeak && spk, h('button.tap', { ariaLabel: 'Chat menu', html: I.more, onclick: () => chatMenu(c, full) })),
    where, h('div.meter', { title: "How full the model's memory is" }, meter), log, h('div.composer', {}, micB, box, send));
};
const noteText = (n) => (n.topic ? n.topic + ': ' : '') + n.text;
async function undoNote({ note, before }) {
  const i = notes.findIndex((n) => n.id === note.id); if (i < 0) return;
  if (before) { notes[i] = before; await saveNote(before); } else { notes.splice(i, 1); await S.del('notes', note.id); }
}
/** Takes notes when enough was said. Trouble here never disturbs the chat. */
async function remember(c, least, signal) {
  if (c.noMemory || !set.memory || !alive(c) || newSince(c) < least) return;
  try {
    const changes = await takeNotes(c, { signal });
    for (const x of changes) await saveNote(x.note);
    if (changes.length) c.noted = changes.map((x) => ({ note: { ...x.note }, before: x.before }));
    await saveChat(c);
  } catch { /* it tries again after the next messages */ }
}
function leave(c) {
  if (!messages(c).length && !c.unsent) { chats = chats.filter((x) => x !== c); S.del('chats', c.id); } else {
    saveChat(c);
    // Only with a model that is awake already: starting one just for this would waste battery.
    if (!jobs.has(c.id) && newSince(c) >= 1 && messages(c).length > 1 && (c.kind === 'cloud' ? set.key : phone.isReady(c, opts(c)))) {
      queue = queue.then(async () => { try { await engineFor(c).ready(c, opts(c)); await remember(c, 1); } catch { /* next time */ } });
    }
  }
  go('home');
}

const GUARD = 'tsuzuki-loading';
let crashNote = '', voiceNote = '';
function answer(c) {
  if (jobs.has(c.id)) return;
  const job = { status: 'Starting…', text: '', ac: new AbortController(), mid: C.newId() };
  jobs.set(c.id, job);
  if (set.speak) { V.unlock(true); warmVoice(c); } // still inside the tap that asked for the answer
  let aloud = null; // the answer while it is written and read at the same time
  const mayRead = () => set.speak && view.name === 'chat' && view.id === c.id && !document.hidden && !cover;
  const readAlong = () => {
    if (aloud) return aloud.push(job.text);
    // A phone model and Kokoro would slow each other down, so there Kokoro waits for the whole answer.
    if (!job.text.trim() || !mayRead() || (c.kind === 'phone' && kokoroReads(c))) return;
    aloud = V.growing(); aloud.push(job.text); readOut(c, { id: job.mid, content: aloud });
  };
  const st = (t) => { job.status = t; paint(c.id); };
  queue = queue.then(async () => {
    let lock;
    try {
      job.ac.signal.throwIfAborted();
      lock = await navigator.wakeLock?.request('screen').catch(() => null);
      const cold = c.kind === 'phone' && !phone.isReady(c, opts(c));
      if (cold) localStorage.setItem(GUARD, c.model.name); // still there at the next start = Safari closed the app
      const said = await reply(c, opts(c), {
        status: (t) => { if (!t) { localStorage.removeItem(GUARD); t = 'Reading…'; } st(t); },
        thinking: () => { if (!job.text) st('Thinking…'); },
        text: (t) => { job.text = t.replace(/<think>[\s\S]*?(<\/think>|$)/gi, ''); job.status = ''; readAlong(); paint(c.id); },
        carried: () => { saveChat(c); paint(c.id, true); },
      }, job.ac.signal, job.mid);
      aloud?.end(said.content);
      await saveChat(c);
      if (!aloud && mayRead()) readOut(c, said);
      c.noted = null;
      if (c.kind === 'phone' && newSince(c) >= 4 && !c.noMemory && set.memory) { job.text = ''; paint(c.id, true); st('Taking notes…'); }
      await remember(c, 4, job.ac.signal);
      const m = await measure(c); c.fill = m.tokens / m.ctx;
      if (m.pressure !== 'ok') {
        job.text = ''; paint(c.id, true); st('Summing up the earlier part, so the chat can carry on…');
        try { await carryOn(c, { signal: job.ac.signal }); const n = await measure(c); c.fill = n.tokens / n.ctx; await saveChat(c); }
        catch (e) { if (e.name !== 'TooLongError' && e.name !== 'AbortError') throw e; } // the next message tries again
      }
    } catch (e) {
      if (aloud && !aloud.done) { aloud.end(); if (V.speakingId() === job.mid) V.stopSpeaking(); }
      if (e.name === 'AbortError') {
        if (job.text.trim()) part(c).messages.push({ id: C.newId(), role: 'assistant', content: job.text.trim(), at: Date.now(), cut: true });
      } else c.error = explain(e, c);
      await saveChat(c).catch(() => {});
    } finally {
      localStorage.removeItem(GUARD); lock?.release?.().catch(() => {});
      jobs.delete(c.id); paint(c.id, true);
    }
  });
}
// ---------------------------------------------------------------- pictures
let drawn = null; // the answer that just got its picture, to bring it into view
const notDrawn = new Map(); // message id -> why the image model drew nothing
const painter = (p) => (Object.hasOwn(PAINTERS, p.by || '') ? p.by : 'flux'); // the first pictures have no name with them
const romantic = (p) => p?.kind === 'scene' && (p.pose === 'kiss' || p.pose === 'hug');
/** Lists the image models with what each costs and who gets the scene. Nothing goes out before a model is tapped. */
function askPainter(go) {
  sheet('Image model', h('div.stack', {},
    h('p', {}, "Your chat's model describes the moment in one sentence, and the image model you tap draws it as a black silhouette. Only that sentence goes to its company, through OpenRouter, not your chat."),
    group(...Object.entries(PAINTERS).map(([k, x]) => row({ title: x.full, sub: `About $${x.price} a picture. ${x.good ? x.good + ' ' : ''}${x.keeps}`, onclick: () => { closeSheet(); go(k); } }))),
    h('p.sub', {}, `Everyone is dressed, and it goes as far as a kiss or a hug between adults. A model may still refuse a scene, and then the app's own picture stays. You pay from your OpenRouter credit, plus a short message to your chat's model.${set.zdr ? " “Only companies that keep nothing” in Settings is about chats and doesn't change these." : ''}`)));
}
function makePicture(c, m, how = 'scene') {
  if (jobs.has(c.id)) return;
  if (!c.model) return models(c.kind, c);
  if (c.kind === 'cloud' && !set.key) { go('settings'); toast('Add your OpenRouter key first.'); return; }
  const job = { status: 'Planning the picture…', text: '', ac: new AbortController() }; jobs.set(c.id, job);
  queue = queue.then(async () => {
    try {
      job.ac.signal.throwIfAborted();
      if (c.kind === 'phone' && !phone.isReady(c, opts(c))) localStorage.setItem(GUARD, c.model.name);
      const plan = await planPicture(c, m, opts(c), { steps: how === 'steps', by: Object.hasOwn(PAINTERS, how) ? how : '', signal: job.ac.signal, status: (t) => { if (/^Planning/.test(t)) localStorage.removeItem(GUARD); job.status = t; paint(c.id); } });
      m.picture = plan; drawn = m.id; notDrawn.delete(m.id); await saveChat(c);
    } catch (e) { if (Object.hasOwn(PAINTERS, how) && m.picture && e.name !== 'AbortError') {
        // the app draws the moment that was refused, so a kiss that passed the grown-up check is still a kiss; a picture that was paid for stays
        if (romantic(e.scene) && m.picture.kind !== 'flux' && !romantic(m.picture)) { m.picture = e.scene; drawn = m.id; await saveChat(c); }
        notDrawn.set(m.id, e.message);
      } else fail(e); } finally { localStorage.removeItem(GUARD); jobs.delete(c.id); paint(c.id, true); }
  });
}
async function savePicture(plan) {
  try {
    const f = await P.toFile(plan);
    if (navigator.canShare?.({ files: [f] })) return await navigator.share({ files: [f] });
    const a = h('a', { href: URL.createObjectURL(f), download: f.name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1e4);
  } catch (e) { fail(e); }
}
function explain(e, c) {
  if (e.name !== 'TooLongError') return e.message || String(e);
  return { system: "The system prompt is too long for this model's memory. Shorten it, or pick a model with more memory.",
    pins: "The pinned messages fill the model's memory. Unpin some of them.",
    context: "This model's memory is too small to sum up the chat. Raise it in Settings.",
  }[e.what] || "Your message is too long for this model's memory. Send it in smaller pieces.";
}

function editSummary(c, p, done) {
  const t = h('textarea.field', { value: p.summary, rows: 12, ariaLabel: 'Summary' });
  sheet('Summary', h('div.stack', {}, h('p.sub', {}, 'The model reads this in place of the earlier messages. Your earlier messages stay in the chat.'), t,
    h('button.primary', { onclick: () => { p.summary = t.value.trim(); p.rough = false; saveChat(c); closeSheet(); done(); } }, 'Save')));
}

function chatMenu(c, done) {
  const name = h('input.field', { value: c.title, placeholder: 'Name of this chat', ariaLabel: 'Name of this chat', onchange: () => { c.title = name.value.trim(); saveChat(c); done(); } });
  sheet('This chat', h('div.stack', {}, name, group(
    row({ title: 'Sum up now', sub: 'Carry on with a summary before the memory is full', onclick: async () => {
      if (jobs.has(c.id) || messages(c).length < 4) return toast('There is too little to sum up yet.');
      closeSheet(); const job = { status: 'Summing up…', text: '', ac: new AbortController() }; jobs.set(c.id, job); done(true);
      queue = queue.then(async () => {
        try { await engineFor(c).ready(c, opts(c), (t) => { job.status = t; paint(c.id); }); await carryOn(c, { signal: job.ac.signal }); const n = await measure(c); c.fill = n.tokens / n.ctx; await saveChat(c); }
        catch (e) { if (e.name === 'TooLongError') toast('There is too little to sum up yet.'); else fail(e); }
        finally { jobs.delete(c.id); paint(c.id, true); }
      });
    } }),
    row({ title: 'See what the model gets', sub: 'The system prompt, the notes and the recent messages, exactly as they are sent', onclick: () => seePrompt(c) }),
    row({ title: 'Take notes from this chat', sub: c.kind === 'phone' ? 'They stay on this phone' : 'OpenRouter chats can read them',
      right: h('input.sw', { type: 'checkbox', role: 'switch', checked: !c.noMemory, ariaLabel: 'Take notes from this chat', onchange: (e) => { c.noMemory = !e.target.checked; for (const p of c.parts) p.noteIds = null; saveChat(c); } }) }),
    row({ title: 'Choose another system prompt', onclick: () => pickPrompt(c) }),
    V.canListen && row({ title: 'Voice typing language', sub: c.voiceLang ? '' : `Follows the chat. Now: ${heardLang(c) === 'ja-JP' ? '日本語' : 'English'}`,
      right: h('select', { ariaLabel: 'Voice typing language', onchange: (e) => { c.voiceLang = e.target.value; saveChat(c); } },
        ...[['', 'Auto'], ['en-US', 'English'], ['ja-JP', '日本語']].map(([v, t]) => h('option', { value: v, selected: (c.voiceLang || '') === v }, t))) }),
    V.voiceTimes().length && row({ title: 'How fast the voice started', sub: `${V.voiceTimes().at(-1)}. Tap to copy the last ${V.voiceTimes().length === 1 ? 'one' : V.voiceTimes().length}. Times only, none of your chat.`,
      onclick: () => navigator.clipboard.writeText(`Tsuzuki ${VERSION}, ${set.tts}\n${V.voiceTimes().join('\n')}`).then(() => toast('Copied'), () => toast("Safari didn't allow copying.")) }),
    row({ title: 'Delete this chat', danger: true, onclick: () => deleteChat(c) }))));
}

function seePrompt(c) {
  const list = C.buildMessages(c);
  sheet('What the model gets', h('div.stack', {}, h('p.sub', {}, list.length ? 'All of this is sent again with every message you write.' : 'Nothing yet. Write a message first.'),
    ...list.map((m) => h('div.group', {}, h('div.row-body', {}, h('b', {}, { system: 'System prompt and notes', user: 'You', assistant: 'Model' }[m.role]), h('p.sent', {}, m.content))))));
}

// ------------------------------------------------------------------ memory
VIEWS.memory = () => {
  const list = (layer) => notes.filter((n) => n.layer === layer).sort((a, b) => b.updated - a.updated);
  const item = (n) => row({ dot: n.cloudOk ? 'cloud' : 'phone', title: n.topic || n.text, sub: (n.topic ? n.text + ' · ' : '') + (n.cloudOk ? 'All chats can read this' : 'Phone chats only'), onclick: () => editNote(n) });
  const me = list('me'), topics = list('topic');
  return h('div.view', {},
    h('div.bar', {}, h('button.tap', { ariaLabel: 'Back to chats', html: I.back, onclick: () => go('home') }), h('h1'), h('span.tap')),
    h('div.scroll', {}, h('h2.big', {}, 'Memory'),
      h('p.sub', {}, 'New chats start with these notes. What a phone chat teaches the app stays in phone chats and is never sent to OpenRouter.'), h('br'),
      lab('About you'), me.length ? group(...me.map(item)) : h('p.lab', {}, 'Nothing yet.'),
      lab('Going on now'), topics.length ? group(...topics.map(item)) : h('p.lab', {}, 'Nothing yet.'),
      h('br'), group(row({ title: 'Take notes by itself', sub: 'After a few messages, by the model of that chat', right: h('input.sw', { type: 'checkbox', role: 'switch', checked: set.memory, ariaLabel: 'Take notes by itself', onchange: (e) => { set.memory = e.target.checked; saveSet(); } }) }))),
    h('div.composer', {}, h('button.primary', { onclick: () => editNote(null) }, 'Add a note')));
};
function editNote(n) {
  const text = h('textarea.field', { value: n?.text || '', ariaLabel: 'Note', placeholder: 'For example: I prefer short answers.' });
  const topic = h('input.field', { value: n?.topic || '', ariaLabel: 'Topic', placeholder: 'Topic, if it is something going on now (optional)' });
  const learned = n?.from === 'phone';
  const share = h('input.sw', { type: 'checkbox', role: 'switch', checked: !!n?.cloudOk, disabled: learned, ariaLabel: 'OpenRouter chats may read this' });
  sheet(n ? 'Note' : 'New note', h('div.stack', {}, text, topic,
    group(row({ title: 'OpenRouter chats may read this', sub: learned ? 'This came from a phone chat, so it stays on this phone.' : 'Off means only phone chats read it.', right: share })),
    h('button.primary', { onclick: async () => {
      const t = text.value.trim(); if (!t) return toast('Write something first.');
      const x = n || { id: C.newId(), from: 'you' };
      Object.assign(x, { text: t, topic: topic.value.trim(), layer: topic.value.trim() ? 'topic' : 'me', cloudOk: !learned && share.checked, updated: Date.now() });
      if (!n) notes.push(x); await saveNote(x); closeSheet(); draw();
    } }, 'Save'),
    n && h('button.quiet.danger', { onclick: async () => { notes.splice(notes.indexOf(n), 1); await S.del('notes', n.id); closeSheet(); draw(); } }, 'Forget this')));
}

// ----------------------------------------------------------- system prompts
function pickPrompt(c) {
  const use = (p) => { c.system = p?.text || ''; c.promptId = p?.id || null; c.promptName = p?.name || ''; saveChat(c); closeSheet(); draw(); };
  sheet('System prompt', [h('button.primary', { onclick: () => go('edit', { chat: c.id, blank: true }) }, 'Write a new one'), h('br'),
    group(...prompts.map((p) => row({ title: p.name, sub: h('span.sub.one', {}, p.text), onclick: () => use(p) })), row({ title: 'No system prompt', onclick: () => use(null) }))]);
}
VIEWS.prompts = () => h('div.view', {},
  h('div.bar', {}, h('button.tap', { ariaLabel: 'Back to chats', html: I.back, onclick: () => go('home') }), h('h1'), h('button.tap', { onclick: () => fromFiles().then((n) => n && draw()) }, 'From files')),
  h('div.scroll', {}, h('h2.big', {}, 'System prompts'),
    h('p.sub', {}, 'A system prompt tells the model how to behave. Write one here, or bring in notes from Files, such as your Obsidian folder. Ages belong here too: the picture planner reads them when it decides whether a kiss may be drawn.'), h('br'),
    prompts.length ? group(...[...prompts].sort((a, b) => b.updated - a.updated).map((p) => row({ title: p.name, sub: h('span.sub.one', {}, p.text), onclick: () => go('edit', { id: p.id }) }))) : null),
  h('div.composer', {}, h('button.primary', { onclick: () => go('edit', {}) }, 'New prompt')));

const chooseFiles = (accept, multiple) => new Promise((ok) => {
  const i = h('input', { type: 'file', accept, multiple, hidden: true });
  i.addEventListener('change', () => { ok([...i.files]); i.remove(); }); i.addEventListener('cancel', () => { ok([]); i.remove(); });
  document.body.append(i); i.click();
});
const TEXTY = '.md,.markdown,.txt,text/plain,text/markdown';
async function fromFiles() {
  let n = 0;
  for (const f of await chooseFiles(TEXTY, true)) {
    const text = stripFrontMatter(await f.text()); if (!text) continue;
    const p = { id: C.newId(), name: f.name.replace(/\.(md|markdown|txt)$/i, ''), text };
    await savePrompt(p); prompts.push(p); n++;
  }
  if (n) toast(n === 1 ? 'Added one prompt' : `Added ${n} prompts`);
  return n;
}

VIEWS.edit = () => {
  const c = view.chat && chats.find((x) => x.id === view.chat);
  const p = view.blank ? null : prompts.find((x) => x.id === (view.id || c?.promptId));
  const where = `${view.id || ''}|${view.chat || ''}|${view.blank ? 'new' : ''}`;
  const was = { name: p?.name || (c && !view.blank ? c.promptName : '') || '', text: c && !view.blank ? c.system : p?.text || '' };
  const start = set.draft?.where === where ? set.draft : was;
  const undo = [];
  const name = h('input.edit-name', { value: start.name, placeholder: 'Name (optional)', ariaLabel: 'Name of the prompt' });
  const text = h('textarea.edit-text', { value: start.text, ariaLabel: 'System prompt', autocapitalize: 'sentences',
    placeholder: 'Tap here, then tap the microphone on the keyboard and say how the model should behave.\n\nFor example: "You are my English coach. Correct my grammar first, then answer."' });
  const info = h('p.count');
  const undoB = h('button', { onclick: () => { if (!undo.length) return; text.value = undo.pop(); touch(); } }, 'Undo');
  let t;
  const touch = () => {
    const n = C.estimateTokens(text.value);
    const ctx = !c ? set.phoneCtx : c.kind === 'phone' ? set.phoneCtx : Math.min(c.model?.ctx || 1e9, set.cloudCtx);
    const share = Math.round((n / ctx) * 100);
    info.classList.toggle('over', share > 40);
    info.textContent = !n ? 'Your draft is kept while you type.' : share > 40 ? `This fills about ${share}% of the model's memory. Under 25% works better.` : `Uses about ${Math.max(1, share)}% of the model's memory.`;
    undoB.disabled = !undo.length;
    clearTimeout(t); t = setTimeout(() => { set.draft = { where, name: name.value, text: text.value }; saveSet(); }, 300);
  };
  const add = (s) => { undo.push(text.value); const a = text.value.trimEnd(); text.value = a ? a + '\n' + s : s; touch(); text.scrollTop = text.scrollHeight; };
  text.addEventListener('input', touch); name.addEventListener('input', touch);
  const out = () => { clearTimeout(t); set.draft = null; saveSet(); c ? go('chat', { id: c.id }) : go('prompts'); };
  const changed = () => text.value !== was.text || name.value !== was.name;
  const save = async () => {
    const body = text.value.trim(); if (!body) return toast('Write something first.');
    const q = p || { id: C.newId() };
    q.text = body; q.name = name.value.trim() || body.replace(/\s+/g, ' ').slice(0, 40);
    if (!p) prompts.push(q);
    await savePrompt(q);
    if (c) { c.system = q.text; c.promptId = q.id; c.promptName = q.name; await saveChat(c); }
    out();
  };
  view.ready = () => { touch(); if (!start.text) text.focus(); };
  return h('div.view', {},
    h('div.bar', {}, h('button.tap', { onclick: () => { if (!changed() || confirm('Leave without saving?')) out(); } }, 'Cancel'), name, h('button.tap.strong', { onclick: save }, 'Save')),
    text, info,
    h('div.tools', {},
      h('button', { onclick: () => navigator.clipboard.readText().then((s) => s && add(s), () => toast('Safari did not allow pasting.')) }, 'Paste'),
      h('button', { onclick: async () => { const [f] = await chooseFiles(TEXTY); if (f) { add(stripFrontMatter(await f.text())); if (!name.value) name.value = f.name.replace(/\.\w+$/, ''); touch(); } } }, 'From a file'),
      h('button', { onclick: () => sheet('Add a line', group(...LINES.map((l) => row({ title: l, onclick: () => { closeSheet(); add(l); } })))) }, 'Add a line'),
      undoB,
      h('button', { onclick: () => { if (text.value) { undo.push(text.value); text.value = ''; touch(); text.focus(); } } }, 'Clear'),
      p && h('button.danger', { onclick: async () => { if (!confirm('Delete this prompt for good?')) return; prompts = prompts.filter((x) => x !== p); await S.del('prompts', p.id); if (c) c.promptId = null; out(); } }, 'Delete')));
};

// ------------------------------------------------------------------ models
async function models(kind, c) {
  const fresh = !c || !messages(c).length;
  const choose = (k, m) => {
    if (!c) return;
    c.kind = k; c.model = m; c.fill = 0; c.cal = 1; c.error = null; if (messages(c).length) saveChat(c); closeSheet(); draw();
  };
  const body = h('div');
  const tabs = h('div.tabs', {}, ...['phone', 'cloud'].map((k) => h('button.' + k, { ariaPressed: String(k === kind), disabled: !fresh && k !== kind, onclick: () => models(k, c) }, k === 'phone' ? 'On this phone' : 'OpenRouter')));
  sheet(c ? 'Choose a model' : 'Models', body, tabs);
  if (kind === 'phone') await phoneList(body, c, choose, fresh); else await cloudList(body, c, choose, fresh);
}

async function phoneList(body, c, choose, fresh) {
  let have = [];
  try { have = await phone.downloaded(); } catch (e) { fail(e); }
  const known = (url) => PHONE_MODELS.find((m) => url.includes('/' + m.repo + '/'));
  const nameOf = (url) => known(url)?.name || decodeURIComponent(url.split('/').pop()).replace(/\.gguf$/i, '');
  const again = () => body.isConnected && phoneList(body, c, choose, fresh);
  const get = async (repo, name) => {
    if (downloads.has(repo)) return;
    const d = { name, loaded: 0, total: 0, ac: new AbortController() }; downloads.set(repo, d); again();
    let lock;
    try {
      const f = await phone.findFile(repo);
      if (f.size > TOO_BIG && !confirm(`${name} is ${mb(f.size)}. Safari will most likely close the app when it loads. Download it anyway?`)) return;
      const { quota, usage } = await navigator.storage.estimate().catch(() => ({}));
      if (quota && quota - usage < f.size * 1.05) throw new Error(`There isn't enough free space for ${mb(f.size)}.`);
      d.total = f.size; again(); lock = await navigator.wakeLock?.request('screen').catch(() => null);
      S.askToKeep();
      await phone.download(f.url, { signal: d.ac.signal, onProgress: (l, t) => {
        d.loaded = l; d.total = t || f.size;
        const b = document.querySelector(`progress[data-r="${CSS.escape(repo)}"]`);
        if (b) { b.max = d.total; b.value = l; b.nextSibling.textContent = `${mb(l)} of ${mb(d.total)}. Keep the app open.`; } } });
      toast(name + ' is ready');
    } catch (e) { fail(e); } finally { downloads.delete(repo); lock?.release?.().catch(() => {}); again(); }
  };
  const ready = have.map((m) => row({ dot: 'phone', title: nameOf(m.url), sub: mb(m.size) + (c?.model?.id === m.url ? ' · in use' : ''),
    onclick: c ? () => choose('phone', { id: m.url, name: nameOf(m.url) }) : undefined,
    right: h('span.tap.danger', { role: 'button', tabIndex: 0, onclick: async (e) => { e.stopPropagation(); if (!confirm(`Delete ${nameOf(m.url)} from this phone?`)) return; await phone.remove(m.url).catch(fail); again(); } }, 'Delete') }));
  const rest = PHONE_MODELS.filter((k) => !have.some((m) => m.url.includes('/' + k.repo + '/')));
  const extra = [...downloads].filter(([r]) => !PHONE_MODELS.some((k) => k.repo === r)).map(([repo, d]) => ({ repo, name: d.name, note: '' }));
  const repo = h('input.field', { placeholder: 'maker/model-GGUF', autocapitalize: 'off', autocomplete: 'off', spellcheck: false, ariaLabel: 'Hugging Face model' });
  body.replaceChildren(
    fastBuild() ? '' : h('p.sub', {}, 'Phone models run slowly on this version of iOS. Version 27.3 or later is much faster.'),
    ready.length ? h('div', {}, lab(c ? 'Tap one to use it' : 'On this phone'), group(...ready)) : '',
    rest.length || extra.length ? lab('Download once, then use it with no internet') : '',
    ...[...rest, ...extra].map((k) => { const d = downloads.get(k.repo); return h('div.group', {}, h('div.row-body.stack', {},
      h('div', {}, h('b', {}, k.name), k.size ? h('span.sub', {}, ' ' + mb(k.size)) : null), k.note && h('p.sub', {}, k.note),
      d ? h('div', {}, h('progress', { max: d.total || 1, value: d.loaded, 'data-r': k.repo }), h('p.sub', {}, d.total ? `${mb(d.loaded)} of ${mb(d.total)}. Keep the app open.` : 'Finding the file…'), h('button.quiet', { onclick: () => d.ac.abort() }, 'Stop'))
        : h('button.quiet', { onclick: () => get(k.repo, k.name) }, 'Download'))); }),
    h('details', {}, h('summary.sub', {}, 'Another model'), h('div.stack', {}, h('p.sub', {}, 'Any GGUF model on Hugging Face, best under 600 MB. Or a .gguf file from the Files app.'), repo,
      h('button.quiet', { onclick: () => { const r = repo.value.trim().replace(/^https:\/\/huggingface\.co\//, '').split('/').slice(0, 2).join('/'); r && get(r, r.split('/').pop()); } }, 'Download it'),
      h('button.quiet', { onclick: async () => { const [f] = await chooseFiles('.gguf,application/octet-stream'); if (!f) return; try { toast('Copying the file…'); await phone.importFile(f); again(); } catch (e) { fail(e); } } }, 'Choose a .gguf file'))));
}

async function cloudList(body, c, choose) {
  if (!set.key) { body.replaceChildren(h('div.stack', {}, h('p', {}, 'OpenRouter needs your own key. You add it once, in Settings.'), h('button.primary', { onclick: () => go('settings') }, 'Open Settings'))); return; }
  body.replaceChildren(h('p.sub', {}, 'Getting the list of models…'));
  let list; try { list = await cloud.models(); } catch (e) { body.replaceChildren(h('p', {}, e.message || "I couldn't reach OpenRouter.")); return; }
  const out = h('div');
  const q = h('input.field', { type: 'search', placeholder: 'Search models', ariaLabel: 'Search models', autocapitalize: 'off', oninput: () => show() });
  const price = (m) => (m.inPrice || m.outPrice ? `$${+m.inPrice.toFixed(2)} in, $${+m.outPrice.toFixed(2)} out per million tokens` : 'Free');
  const item = (m) => row({ dot: 'cloud', title: m.name, sub: price(m), onclick: c && (() => { set.recentCloud = [m.id, ...set.recentCloud.filter((x) => x !== m.id)].slice(0, 6); saveSet(); choose('cloud', { id: m.id, name: m.name, ctx: m.ctx }); }) });
  const show = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    const recent = words.length ? [] : set.recentCloud.map((id) => list.find((m) => m.id === id)).filter(Boolean);
    const hits = list.filter((m) => words.every((w) => (m.name + ' ' + m.id).toLowerCase().includes(w))).slice(0, 60);
    out.replaceChildren(recent.length ? h('div', {}, lab('Used lately'), group(...recent.map(item))) : '', hits.length ? group(...hits.map(item)) : h('p.sub', {}, 'No model has that name.'));
  };
  body.replaceChildren(q, h('br'), h('br'), out); show();
}

// ---------------------------------------------------------------- settings
VIEWS.settings = () => {
  const key = h('input.field', { type: 'password', value: set.key, placeholder: 'sk-or-…', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, ariaLabel: 'OpenRouter key' });
  const note = h('p.sub', { role: 'status' }, set.key ? 'A key is saved on this phone.' : 'No key yet.');
  const saveKey = async () => {
    const k = key.value.trim(); note.textContent = 'Checking…';
    if (!k) { set.key = cloud.key = ''; await saveSet(); note.textContent = 'The key is gone from this phone.'; return; }
    try { const r = await cloud.checkKey(k); set.key = cloud.key = k; await saveSet(); S.askToKeep();
      note.textContent = 'The key works.' + (r.left != null ? ` $${(+r.left).toFixed(2)} left on its limit.` : r.limit == null ? ' It has no spending limit. You can set one on OpenRouter.' : ''); }
    catch (e) { note.textContent = e.message; }
  };
  const pick = (k, vals, fmt) => h('select', { ariaLabel: k, onchange: (e) => { set[k] = +e.target.value; saveSet(); } }, ...vals.map((v) => h('option', { value: v, selected: v === set[k] }, fmt(v))));
  const flip = (k, fn) => h('input.sw', { type: 'checkbox', role: 'switch', checked: set[k], ariaLabel: k, onchange: (e) => { set[k] = e.target.checked; fn?.(); saveSet(); } });
  const backup = async () => {
    const f = new File([JSON.stringify(await S.exportAll())], `tsuzuki-${new Date().toISOString().slice(0, 10)}.json`, { type: 'application/json' });
    if (navigator.canShare?.({ files: [f] })) return navigator.share({ files: [f] }).catch(fail);
    const a = h('a', { href: URL.createObjectURL(f), download: f.name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1e4);
  };
  const restore = async () => {
    const [f] = await chooseFiles('.json,application/json'); if (!f) return;
    try { const n = await S.importAll(JSON.parse(await f.text())); await loadAll(); toast(`Brought back ${n.chats} chats, ${n.prompts} prompts and ${n.notes} notes`); } catch (e) { toast(e instanceof SyntaxError ? 'That is not a Tsuzuki backup file.' : e.message); }
  };
  const sw = h('input.sw', { type: 'checkbox', role: 'switch', checked: set.lock, ariaLabel: 'Lock with Face ID', onchange: async () => {
    const look = () => { sw.checked = set.lock; sw.disabled = false; };
    if (sw.checked) { sw.disabled = true; return lockOn(look); }
    set.lock = false; await saveSet(); look();
  } });
  const lockRow = row({ title: 'Lock with Face ID', sub: 'When you open the app, or come back after a minute. Your phone passcode works too. It hides the app from other people, but does not encrypt what is saved.', right: sw });
  lockRow.hidden = !set.lock; L.canLock().then((y) => { lockRow.hidden = !y && !set.lock; });
  return h('div.view', {},
    h('div.bar', {}, h('button.tap', { ariaLabel: 'Back to chats', html: I.back, onclick: () => go('home') }), h('h1'), h('span.tap')),
    h('div.scroll', {}, h('h2.big', {}, 'Settings'),
      lab('OpenRouter'), h('div.group', {}, h('div.row-body.stack', {}, key,
        h('button.quiet', { onclick: () => navigator.clipboard.readText().then((s) => { key.value = s.trim(); saveKey(); }, () => toast('Safari did not allow pasting.')) }, 'Paste my key'),
        h('button.primary', { onclick: saveKey }, 'Save and check'), note),
        row({ title: 'Only companies that keep nothing', sub: 'Uses zero data retention. Some models are not offered this way.', right: flip('zdr', () => { cloud.zdr = set.zdr; }) }),
        row({ title: 'Sum up after', sub: 'Every message resends the chat, so a smaller number costs less.', right: pick('cloudCtx', [8192, 16384, 32768, 65536, 131072], (v) => Math.round(v / 1000) + 'k tokens') })),
      lab('On this phone'), group(
        row({ title: 'Models', sub: 'Download or delete', onclick: () => models('phone') }),
        row({ title: 'Memory for each chat', sub: 'More memory means fewer summaries. If the app closes by itself, make it smaller.', right: pick('phoneCtx', [2048, 4096, 8192], (v) => Math.round(v / 1000) + 'k tokens') }),
        row({ title: 'Use the graphics chip', sub: 'Faster. Turn it off if answers come out garbled.', right: flip('gpu') })),
      V.canSpeak || V.canListen ? voiceSettings(flip) : null,
      lab('Your chats'), group(
        row({ title: 'Save a backup file', sub: 'Chats, prompts and notes, without your key. Deleting the app icon deletes everything in the app.', onclick: backup }),
        row({ title: 'Bring back a backup', onclick: restore }), lockRow),
      h('p.sub', {}, 'Phone models run on wllama and llama.cpp (MIT license). The Kokoro voice runs on kokoro-js (Apache 2.0), ONNX Runtime (MIT) and eSpeak NG (GPL 3). The things in pictures are made from Fluent Emoji by Microsoft (MIT), the people from MakeHuman (CC0).')));
};

function voiceSettings(flip) {
  const box = h('div');
  let have = false;
  const fill = () => {
    const choose = (k, lang) => {
      const opt = (v, t) => h('option', { value: v, selected: v === set[k] }, t);
      return h('select', { ariaLabel: lang === 'ja' ? 'Japanese voice' : 'English voice', onchange: (e) => { set[k] = e.target.value; saveSet(); } },
        opt('', 'Best on this phone'),
        lang === 'en' && have && h('optgroup', { label: 'Kokoro, downloaded' }, ...K.VOICES.map(([id, name, who]) => opt(KOKORO + id, `${name} · ${who}`))),
        ...V.voices(lang).map((v) => opt(v.voiceURI, `${v.name}${v.localService ? '' : ' · online'}`)));
    };
    const online = V.voices('en').concat(V.voices('ja')).some((v) => !v.localService);
    const speed = h('select', { ariaLabel: 'Speed', onchange: (e) => { set.rate = +e.target.value; saveSet(); } },
      ...[[0.7, 'Slow'], [0.85, 'A little slow'], [1, 'Normal'], [1.15, 'A little fast'], [1.3, 'Fast']].map(([v, t]) => h('option', { value: v, selected: v === set.rate }, t)));
    const tryIt = () => { V.stopSpeaking(); V.unlock(true); phoneRead('Hello! This is how answers will sound. こんにちは。日本語はこの声で読みます。'); };
    box.replaceChildren(lab('Voice on this phone'), group(
      V.canSpeak && row({ title: 'Read answers aloud', sub: 'Each new answer, while it is still being written. The speaker button in a chat does the same.', right: flip('speak', () => (set.speak ? V.unlock(true) : V.stopSpeaking())) }),
      V.canSpeak && row({ title: 'Speed', right: speed }),
      V.canSpeak && row({ title: 'English voice', right: choose('voiceEn', 'en') }),
      V.canSpeak && row({ title: 'Japanese voice', right: choose('voiceJa', 'ja') }),
      V.canSpeak && row({ title: 'Try the voices', onclick: tryIt }),
      V.canSpeak && V.canPlay && K.canRun && kokoroRow(have, look),
      V.canListen && row({ title: 'Voice typing', sub: 'The microphone next to the message box. The browser may send the sound to its maker (Apple, in Safari) to turn it into text.', right: flip('voiceOk') })),
    V.canSpeak && h('p.sub.vnote', {}, 'These voices are on this phone, so the text stays here. Safari only offers its basic voices, not the ones you download in the iPhone Settings.'
      + (online ? ' Voices marked online send the text to the browser maker. Phone chats never use them.' : '')));
  };
  const look = async () => { have = await K.has(); fill(); };
  voiceLook = look;
  fill(); look();
  return h('div', {}, box, V.canPlay ? cloudVoiceSettings() : null);
}

/** Download, progress or delete for the Kokoro voice. */
function kokoroRow(have, look) {
  const about = 'Runs on this phone and works with no internet. Kokoro reads the English; Japanese stays with the phone voice.';
  if (kokoroJob) return h('div.row-body.stack', {}, h('b', {}, 'Kokoro, a natural English voice'),
    h('progress', { max: kokoroJob.total, value: kokoroJob.loaded, id: 'kokoro-bar' }), h('p.sub', {}, `${mb(kokoroJob.loaded)} of ${mb(kokoroJob.total)}. Keep the app open.`),
    h('button.quiet', { onclick: () => kokoroJob?.ac.abort() }, 'Stop'));
  if (have) return h('div.row-body.stack', {}, h('b', {}, 'Kokoro, a natural English voice'), h('p.sub', {}, `${about} The first sentence takes several seconds, and there can be pauses between sentences. If the app closes by itself while reading, use a phone voice.`),
    h('button.quiet.danger', { onclick: async () => {
      if (!confirm('Delete the Kokoro voice from this phone?')) return;
      V.stopSpeaking(); await K.remove().catch(fail);
      if (set.voiceEn.startsWith(KOKORO)) { set.voiceEn = ''; await saveSet(); }
      look(); } }, 'Delete it'));
  const get = async () => {
    if (kokoroJob) return;
    kokoroJob = { loaded: 0, total: K.SIZE, ac: new AbortController() }; look();
    let lock;
    try {
      const { quota, usage } = await navigator.storage.estimate().catch(() => ({}));
      if (quota && quota - usage < K.SIZE * 1.05) throw new Error(`There isn't enough free space for ${mb(K.SIZE)}.`);
      S.askToKeep(); lock = await navigator.wakeLock?.request('screen').catch(() => null);
      await K.download({ signal: kokoroJob.ac.signal, onProgress: (l, t) => {
        kokoroJob.loaded = l;
        const b = $('kokoro-bar'); if (b) { b.value = l; b.nextSibling.textContent = `${mb(l)} of ${mb(t)}. Keep the app open.`; } } });
      set.voiceEn = KOKORO + K.VOICES[0][0]; await saveSet(); toast('Kokoro is ready and chosen as the English voice.');
    } catch (e) { fail(e); } finally { kokoroJob = null; lock?.release?.().catch(() => {}); voiceLook?.(); }
  };
  return h('div.row-body.stack', {}, h('b', {}, 'Kokoro, a natural English voice'), h('p.sub', {}, `${about} Download once, ${mb(K.SIZE)}.`), h('button.quiet', { onclick: get }, 'Download'));
}

/** Natural voices from OpenRouter, for OpenRouter chats only. */
function cloudVoiceSettings() {
  const box = h('div', {}, h('p.sub.vnote', {}, 'Getting the list of voices…'));
  const fill = (models) => {
    if (!box.isConnected) return; // Settings was closed meanwhile
    const m = models.find((x) => x.id === set.tts), pick = V.PICKS.find((x) => x.id === set.tts);
    const opt = (x) => h('option', { value: x.id, selected: x.id === set.tts }, x.name);
    const which = h('select', { ariaLabel: 'Voices in OpenRouter chats', onchange: (e) => {
      const id = e.target.value, p = V.PICKS.find((x) => x.id === id), mm = models.find((x) => x.id === id);
      set.tts = id; set.ttsEn = p?.en || mm?.voices[0] || ''; set.ttsJa = p?.ja || mm?.voices[0] || ''; saveSet(); fill(models);
    } },
    h('option', { value: '' }, 'The phone voices above'),
    h('optgroup', { label: 'Good to start with' }, ...V.PICKS.map((p) => models.find((x) => x.id === p.id)).filter(Boolean).map(opt)),
    h('optgroup', { label: 'All' }, ...models.filter((x) => !V.PICKS.some((p) => p.id === x.id)).sort((a, b) => a.name.localeCompare(b.name)).map(opt)));
    const voice = (k, label) => h('select', { ariaLabel: label, onchange: (e) => { set[k] = e.target.value; saveSet(); } },
      ...(m?.voices || []).map((v) => h('option', { value: v, selected: v === set[k] }, v)));
    const tryIt = () => {
      if (!set.key) return toast('Add your OpenRouter key first.');
      V.stopSpeaking(); V.unlock(true);
      V.speakCloud('Hello! This is how answers in OpenRouter chats will sound. こんにちは。日本語はこのように聞こえます。',
        { key: set.key, model: set.tts, voiceEn: set.ttsEn, voiceJa: set.ttsJa, rate: set.rate, zdr: set.zdr }).catch(fail);
    };
    box.replaceChildren(lab('Voice in OpenRouter chats'), group(
      row({ title: 'Read with', sub: m ? pick?.note || 'Priced by OpenRouter per character. See the model on openrouter.ai.' : 'Natural voices from OpenRouter cost a little for each answer read.', right: which }),
      m && row({ title: 'English voice', right: voice('ttsEn', 'OpenRouter English voice') }),
      m && row({ title: 'Japanese voice', right: voice('ttsJa', 'OpenRouter Japanese voice') }),
      m && row({ title: 'Try this voice', sub: 'Costs a fraction of a cent.', onclick: tryIt })),
    h('p.sub.vnote', {}, "With an OpenRouter voice, the answer's text goes to OpenRouter and the company behind the voice, and each reading is paid from your OpenRouter credit. Listening again to the same answer is free while the app stays open. Phone chats always use the phone voices."
      + (set.zdr ? ' Only companies that keep nothing are used, as set above, so some voices may not work.' : '')));
  };
  V.cloudVoices().then(fill, (e) => box.replaceChildren(lab('Voice in OpenRouter chats'), h('p.sub.vnote', {}, (e.message || "I couldn't get the voices.") + ' Open Settings again to retry.')));
  return box;
}

// ------------------------------------------------------------------- start
async function loadAll() {
  set = { ...DEFAULTS, ...(await S.get('settings', 'main')) };
  [chats, prompts] = [await S.all('chats'), await S.all('prompts')];
  notes.splice(0, notes.length, ...(await S.all('notes')));
  cloud.key = set.key; cloud.zdr = set.zdr;
  if (!set.seeded) {
    for (const [name, text] of STARTERS) { const p = { id: C.newId(), name, text }; await savePrompt(p); prompts.push(p); }
    set.seeded = true; await saveSet();
  }
}
async function start() {
  if ('serviceWorker' in navigator) {
    try {
      const had = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) { newer = true; freshen(); } });
      const reg = await navigator.serviceWorker.register('./sw.js');
      // An app on the home screen can stay open for days, so it also looks when it comes back to the front.
      addEventListener('visibilitychange', () => { if (!document.hidden) { reg.update().catch(() => {}); freshen(); } });
      // The first visit has no worker yet. Load once more so the app gets its headers.
      if (!window.crossOriginIsolated && !sessionStorage.getItem('again')) {
        await navigator.serviceWorker.ready; sessionStorage.setItem('again', '1'); location.reload();
        await new Promise((r) => setTimeout(r, 3000)); // a browser may ignore the reload: then start as it is, not with an empty screen
      }
    } catch { /* works without it, only slower and not offline */ }
  }
  const stuck = localStorage.getItem(GUARD);
  if (stuck) { localStorage.removeItem(GUARD); crashNote = `The app closed while ${stuck} was loading. That usually means the model is too big for Safari.`; }
  await loadAll();
  if (set.lock) lockApp();
  if (localStorage.getItem(K.GUARD)) {
    localStorage.removeItem(K.GUARD);
    if (set.voiceEn.startsWith(KOKORO)) { set.voiceEn = ''; await saveSet(); voiceNote = 'The app closed while the Kokoro voice was starting. That usually means Safari ran out of memory, so the phone voice is back. You can choose Kokoro again in Settings.'; }
  }
  draw();
}
addEventListener('pagehide', () => { mic?.cancel(); V.stopSpeaking(); const c = view.name === 'chat' && chats.find((x) => x.id === view.id); if (c && messages(c).length) saveChat(c); });
start().catch((e) => { $('app').textContent = 'Tsuzuki could not start: ' + (e.message || e); });
