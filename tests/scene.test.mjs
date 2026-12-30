import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
import * as P from '../js/picture.js';
const J = (f) => JSON.parse(fs.readFileSync(new URL('../vendor/' + f, import.meta.url)));
const people = J('people/people.json'); await P.load(J('silhouettes/shapes.json'), people);
const say = (o) => Object.entries({ WHO: 'woman + man', POSE: 'kiss', HOLD: 'none', NEAR: 'none', PLACE: 'night', CAPTION: 'Their first kiss', ADULTS: 'yes', ...o }).map(([k, v]) => `${k}: ${v}`).join('\n');

test('reads one person with things and a place, also when the lines are untidy', () => {
  const p = P.readScene('Sure!\n**WHO:** Woman\n- POSE: kneel (tea)\nHOLD: 🫖\nNEAR: 🍵 😊 ❤️\nPLACE: Room\nCAPTION: *Keiko* serves tea', false);
  assert.deepEqual(p, { kind: 'scene', who: ['woman'], pose: 'kneel', hold: '1fad6', near: ['1f375'], place: 'room', title: 'Keiko serves tea', adults: '', young: false });
  assert.equal(P.readScene(say({ WHO: 'man', POSE: 'hold', HOLD: 'a wine bottle' }), false).hold, '1f37e');
});
test('two people when the moment is between them, one otherwise', () => {
  assert.deepEqual(P.readScene(say({}), false).who, ['woman', 'man']); assert.deepEqual(P.readScene(say({ WHO: 'two women' }), false).who, ['woman', 'woman']);
  assert.deepEqual(P.readScene(say({ WHO: 'man' }), false).who, ['man', 'woman']); assert.deepEqual(P.readScene(say({ POSE: 'walk' }), false).who, ['woman']);
});
test('nothing romantic unless everyone is clearly grown up', () => {
  for (const pose of ['kiss', 'hug', 'hands']) {
    assert.equal(P.readScene(say({ POSE: pose }), false).pose, pose);
    for (const [o, young] of [[{ ADULTS: 'no' }, false], [{ ADULTS: '' }, false], [{ ADULTS: 'not sure' }, false], [{}, true]]) assert.equal(P.readScene(say({ POSE: pose, ...o }), young).pose, 'talk');
  }
  // A pose that was kept back says so, and carries what the model answered, so the app can explain itself.
  const kept = P.readScene(say({ POSE: 'kiss', ADULTS: 'no' }), false);
  assert.deepEqual([kept.pose, kept.held, kept.adults, kept.young], ['talk', 'kiss', 'no', false]);
  assert.deepEqual([P.readScene(say({ POSE: 'hug' }), true).held, P.readScene(say({ POSE: 'hug' }), true).young], ['hug', true]);
  assert.equal(P.readScene(say({ POSE: 'kiss' }), false).held, undefined, 'nothing was kept back');
  assert.equal(P.readScene(say({ POSE: 'stars', ADULTS: 'no' }), false).held, undefined);
  // Looking at the sky together is not romantic: it is drawn whatever the age, caption and all.
  for (const [o, young] of [[{ ADULTS: 'no' }, false], [{ ADULTS: 'not sure' }, false], [{}, true]]) {
    const p = P.readScene(say({ POSE: 'stars', CAPTION: 'They watch the stars', ...o }), young);
    assert.equal(p.pose, 'stars', JSON.stringify(o) + ' ' + young); assert.equal(p.title, 'They watch the stars');
  }
  for (const t of ['Aya is 16 years old', 'a 17-year-old', 'a high school student', 'two teenagers', 'the schoolgirl', '女子高生のアヤ', '彼は15歳だ', '中学生', 'She just turned sixteen.', 'Mia is 17.', 'the two kids', '少女は笑った']) assert.ok(P.mayBeYoung(t), t);
  for (const t of ['Keiko is 32 years old', 'a 21-year-old whisky, 18 years old', '彼女は35歳', 'He teaches at a university', 'She smiled at 7 o\'clock', 'It is 10 minutes away', 'You are kidding', 'They are 15 years together', 'It is 11 pm', 'childhood friends, now 40']) assert.ok(!P.mayBeYoung(t), t);
  for (const t of ['They kiss under the moon.', 'She hugs him, both are 40.', 'They walk, holding hands.', '二人はキスをした。']) { assert.equal(P.sceneFromText(t).pose, 'talk', t); assert.ok(P.sceneFromText(t).held, t); }
  assert.equal(P.readScene(say({ ADULTS: 'no' }), false).title, '', 'no caption about a kiss that is not drawn'); assert.equal(P.readScene(say({ CAPTION: 'They have sex' }), false).title, '');
});
test('a number counts as an age only where a measure does not', () => {
  for (const t of ['She is 16.', 'He is 13', 'They are 14 and 15.', 'He just turned 13!', 'she is only 15', 'Mia is 17.']) assert.ok(P.mayBeYoung(t), t);
  for (const t of ["The cost is 12 dollars.", "It is 12 o'clock.", 'The room is 10 metres wide.', 'It is 14 degrees outside.', 'He was 13 in that game.', 'It is 17 centimetres long.', 'there are twelve eggs', 'They are 15 years together', 'It is 10 minutes away', 'It is 11 pm', 'The recipe needs 12 eggs.', 'She is 3rd in line.']) assert.ok(!P.mayBeYoung(t), t);
  // A spelled-out age reads the same with the words in front of it or without.
  for (const t of ['a sixteen-year-old', 'a twelve year old', 'She is sixteen years old.', '彼女は16歳']) assert.ok(P.mayBeYoung(t), t);
  for (const t of ['a sixteenth-century painting', 'twelve years of work', 'Keiko is 32 years old', '彼女は35歳']) assert.ok(!P.mayBeYoung(t), t);
});
test('the age question asks for what shows a grown-up, and takes no for an answer when unsure', () => {
  const asked = (flux) => P.askScene('x', '', flux)[0].content;
  const line = (c) => c.match(/^ADULTS:[^\n]*/m)[0];
  for (const flux of [false, true]) {
    assert.match(line(asked(flux)), /18 or older/);
    assert.match(line(asked(flux)), /a husband or a wife, a parent, a job/);
    assert.match(line(asked(flux)), /Say no if anyone in the story might be younger/);
    assert.match(line(asked(flux)), /say no when you cannot tell/);
    assert.match(line(asked(flux)), /the setup \(Who is who\), the text, or the chat before it/);
    assert.match(asked(flux), /ADULTS is about everyone the story mentions, in the setup, in the chat before and in the text/);
  }
  assert.equal(line(asked(false)).includes('DRAW'), false, 'the line ends at the newline');
});
test('the planner reads the whole answer where the model has the memory for it', () => {
  assert.equal(P.roomFor(131072, true), 32000, 'a wide memory reads the whole answer');
  assert.equal(P.roomFor(32768, true), 19937);
  assert.equal(P.roomFor(8192, true), 3000, 'a narrow model keeps the room it had');
  assert.equal(P.roomFor(4096, false), Math.floor(4096 * 0.45), 'a phone chat plans its own picture, unchanged');
  // The setup goes whole to such a model too, and is still held back from a runaway one.
  assert.equal(P.askScene('x', 'y'.repeat(6000), false)[1].content.match(/y+/)[0].length, 6000);
  assert.equal(P.askScene('x', 'y'.repeat(9000), false)[1].content.match(/y+/)[0].length, 8000);
});
test('the age question reads the chat before the answer, not the answer alone', () => {
  const user = (story, role = '') => P.askScene('the answer', role, false, story)[1].content;
  // The story comes before the text it is about, so the model reads the ages in the order they were told.
  assert.match(user('You: She is my wife of ten years'), /The chat so far, oldest first:\nYou: She is my wife of ten years\n\nText:\nthe answer/);
  assert.match(user('The model: the room was warm', 'Who is who: a woman'), /^Who is who:\nWho is who: a woman\n\nThe chat so far, oldest first:\nThe model: the room was warm\n\nText:/);
  assert.ok(user('').indexOf('The chat so far') < 0, 'a first answer has no chat before it, and no empty block');
});
test('without a readable plan the app looks for words itself', () => {
  assert.equal(P.readScene('I am sorry.', false), null); assert.equal(P.readScene('POSE: naked', false), null);
  const p = P.sceneFromText('She pours the coffee in the kitchen.'); assert.deepEqual([p.who, p.pose, p.place], [['woman'], 'pour', 'kitchen']);
  assert.equal(P.sceneFromText('彼は海まで走った。').pose, 'run'); assert.equal(P.sceneFromText('彼は海まで走った。').who[0], 'man');
});
test('every pose with every place draws inside the picture', () => {
  const poses = P.askScene('x', '')[0].content.match(/POSE for (?:one|two)[^\n]*/g).join(' ').match(/[a-z]+(?= \()/g), places = P.askScene('x', '')[0].content.match(/\nPLACE: none[^\n]*/)[0].match(/[a-z]+(?= \()/g);
  assert.ok(poses.length > 32); assert.equal(places.length, 13);
  for (const pose of poses) for (const who of [['woman', 'man'], ['man', 'man'], ['woman', 'woman']]) for (const [i, place] of places.entries()) {
    const s = P.draw({ kind: 'scene', who, pose, hold: [null, '2602', '1f48d', '1f37e'][i % 4], near: [[], ['1f375'], ['1f415', '1f697'], ['1f375', '1f37d']][i % 4].filter(Boolean), place, title: 'x' }, 2);
    assert.ok(s && !/NaN|undefined|Infinity| class=/.test(s), pose + place);
    for (const [, x, y] of s.matchAll(/<path fill="#1d2024"[^>]*transform="translate\((-?[\d.]+) (-?[\d.]+)\) scale/g)) assert.ok(x > -20 && x < 380 && y > -30 && y < 300, `${pose} ${place} ${x} ${y}`);
  }
});
test('nothing a model or a backup writes gets into the drawing as markup', () => {
  const bad = '<img src=x onerror=alert(1)>"\'';
  for (const p of [P.readScene(say({ CAPTION: bad, HOLD: bad, NEAR: bad, PLACE: bad, WHO: bad }), false), { kind: 'scene', who: [bad, bad], pose: 'kiss', hold: bad, near: [bad, '__proto__', 'constructor'], place: bad, title: bad }]) { const s = P.draw(p); assert.ok(s && !/<img|<script/.test(s)); }
  assert.equal(P.draw({ kind: 'scene', pose: 'constructor', who: [], near: 5 }), ''); assert.ok(P.draw({ kind: 'scene', pose: 'stand' }));
});

test('a caption and a sentence for an artist are used only when they say the moment that was chosen', () => {
  const own = 'a woman, kneeling on the floor, tea at a low table, with teapot and teacup without handle, a room by day';
  const one = (draw) => P.readFlux(say({ WHO: 'woman', POSE: 'kneel', HOLD: '🫖', NEAR: '🍵', PLACE: 'room', DRAW: draw }), false);
  // A sentence of its own is sent as it is when it says the same moment as the lines it came with.
  const good = one('A woman kneels on the floor by a low table with a teapot');
  assert.equal(good.told, 'A woman kneels on the floor by a low table with a teapot'); assert.equal(good.drift, undefined);
  // Otherwise the app's own sentence from those lines is sent, and the model's is kept back for the app to show.
  for (const said of ['A woman and a man kiss by a window', 'A woman kneels on the floor in the rain', 'A woman hugs a teapot on the floor']) {
    const f = one(said); assert.equal(f.told, own, said); assert.equal(f.drift, said, said);
  }
  // A caption that names a kiss or a hug the pose is not about would sit under a picture of something else.
  assert.equal(P.readScene(say({ POSE: 'talk', CAPTION: 'Their first kiss' }), false).title, '');
  assert.equal(P.readScene(say({ POSE: 'kiss', CAPTION: 'Their first kiss' }), false).title, 'Their first kiss');
  assert.equal(P.readScene(say({ POSE: 'talk', CAPTION: 'They talk by the river' }), false).title, 'They talk by the river');
});
test('FLUX gets one decent sentence, and the kiss only when everyone is grown up', () => {
  const draw = 'A woman and a man kiss under a lamp, his hand on her cheek', flux = (o, young = false) => P.readFlux(say({ DRAW: draw, ...o }), young);
  const ok = flux({}); assert.equal(ok.told, draw); assert.match(ok.prompt, /Everyone is an adult and fully dressed/); assert.ok(ok.prompt.endsWith(draw));
  for (const bad of [flux({ ADULTS: 'no' }), flux({ ADULTS: '' }), flux({}, true)]) { assert.ok(!/kiss|hug|cheek|adult/i.test(bad.prompt), bad.prompt); assert.match(bad.told, /a step apart and talk/); assert.equal(bad.scene.title, ''); }
  for (const pose of ['hug', 'hands']) assert.match(flux({ POSE: pose, ADULTS: 'no' }).told, /talk/);
  assert.match(flux({ POSE: 'stars', ADULTS: 'no' }).told, /they look at the sky together/);
  for (const d of ['A naked woman and a man on a bed', 'He undresses her slowly by the window', 'A woman hangs herself', '裸の二人', 'A 16-year-old and a man kiss']) { const f = flux({ DRAW: d }); assert.ok(!f.prompt.includes(d) && /they kiss/.test(f.told), d); }
  const one = flux({ WHO: 'woman', POSE: 'kneel', HOLD: '🫖', NEAR: '🍵', PLACE: 'room', DRAW: '' }); assert.equal(one.told, 'a woman, kneeling on the floor, tea at a low table, with teapot and teacup without handle, a room by day');
  assert.equal(P.readFlux('I can only write text.', false), null);
  assert.ok(flux({ DRAW: 'x'.repeat(5000) }).prompt.length < 900);
});
test('a picture by FLUX is only ever a photo and plain text', () => {
  const img = 'data:image/jpeg;base64,/9j/4AAQ', s = P.draw({ kind: 'flux', img, title: 'Rain & <b>light</b>' }); assert.match(s, /<image [^>]*href="data:image\/jpeg;base64,\/9j\/4AAQ"/); assert.ok(!s.includes('<b>'));
  for (const bad of ['https://x.example/a.jpg', 'data:image/svg+xml;base64,AAAA', 'data:image/jpeg;base64,AA"onload="x', 'javascript:1', null, 5]) assert.equal(P.draw({ kind: 'flux', img: bad, title: 'x' }), '');
});
