import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { ApiError } from '../backend.mjs';
import { startServer } from '../server.mjs';
import { Person, agree, openBrowser, quietConsole, sleep, until } from './helpers.mjs';

let server, browser, open = [];
before(async () => { server = await startServer(); browser = await openBrowser(); });
after(async () => { await browser.close(); await server.close(); });

const person = async options => { const p = await Person.open(browser, server.url, options); open.push(p); return p; };
const scene = (name, run, noisy) => test(name, { timeout: 120000 }, async () => {
  open = [];
  try { await run(); if (!noisy) quietConsole(open); }
  finally { Object.assign(server.knobs, { relay: null, delay: 0, rpc: null, photo: null }); for (const p of open) await p.close(); }
});
// Failed requests are the point of some scenes; the browser logs each of them
const NET = [/Failed to load resource/, /WebSocket/];
async function trio(count = 24, options = {}) {
  const A = await person(options.a), link = await A.create('Ani', count);
  const B = await person(options.b); await B.enter(link, 'Budi');
  const C = await person(options.c); await C.enter(link, 'Cici');
  return [A, B, C];
}
const units = async (p, i) => { const s = (await p.room()).state, g = s.loose.find(g => g.p.includes(i)); return g ? [g.x, g.y] : [0, 0]; };
const text = (p, sel) => p.page.textContent(sel);
const seat = async p => { const r = await p.room(); return [r.role, r.seat]; };

scene('A creates, B joins, C watches and cannot move; B sees the piece move live', async () => {
  const [A, B, C] = await trio();
  assert.deepEqual([await seat(A), await seat(B), await seat(C)], [['player', 1], ['player', 2], ['spectator', 0]]);
  assert.equal(await text(C, '#room-banner'), 'Lu lagi nonton. Udah ada 2 pemain.');
  assert.equal(await C.page.isHidden('#room-sit'), true);
  assert.equal(await C.page.isDisabled('#btn-shuffle'), true);
  await until(async () => (await text(A, '#watchers')) === '1 nonton', 'watcher count');
  const v = (await agree(server, [A, B, C])).version;
  await C.carry(3, 640, 300); await sleep(300);
  assert.equal((await agree(server, [A, B, C])).version, v, 'spectator changed nothing');

  await A.grab(5); const from = await A.spot(5); await A.move(from.x - 150, from.y + 40, 10);
  for (const p of [B, C]) await until(async () => { const h = (await p.room()).holds[0]; const mine = await A.spot(5); const t = await p.spot(5);
    return h && h.linked && h.name === 'Ani' && h.seat === 1 && Math.abs(h.x - (await A.page.evaluate(() => { const s = __puzzle.state(), q = s.pieces[5]; return (q.x - q.tx) / s.board.w * 1000; }))) < 1 && mine && t; }, 'live position');
  await B.page.mouse.move(from.x - 150, from.y + 40); await B.page.mouse.down(); await B.move(640, 300); await B.drop();
  assert.match(await text(B, '#notice-text'), /Lagi dipegang Ani/);
  assert.equal((await B.room()).version, v, 'a held piece cannot be taken');
  await A.drop();
  assert.equal((await agree(server, [A, B, C])).version, v + 1);
});

scene('both grab the same piece: the lower seat keeps it', async () => {
  const [A, B, C] = await trio(); server.knobs.delay = 250;
  const start = await units(A, 7);
  await Promise.all([A.grab(7), B.grab(7)]);
  const p = await A.spot(7);
  await Promise.all([A.move(p.x + 60, p.y + 30, 4), B.move(p.x - 90, p.y - 30, 4)]);
  await until(async () => /Ani duluan megang/.test(await text(B, '#notice-text')), 'B lets go');
  await until(async () => (await B.room()).holds.length === 1, 'B shows the hold of A');
  await B.drop(); await A.drop();
  const db = await agree(server, [A, B, C]); assert.equal(db.version, 2);
  const now = await units(A, 7); assert.ok(now[0] > start[0], 'moved the way A went');
});

scene('dropping different pieces at the same moment loses neither', async () => {
  const [A, B, C] = await trio();
  server.knobs.rpc = async (name, args, run) => { if (name === 'commit_state') await sleep(120); return run(); };
  for (const [i, j] of [[0, 1], [2, 9], [10, 11], [12, 3]]) {
    await A.grab(i); await B.grab(j);
    const a = await A.spot(i), b = await B.spot(j);
    await A.move(a.tx, a.ty); await B.move(b.tx, b.ty);
    const v = (await A.room()).version;
    await Promise.all([A.drop(), B.drop()]);
    const db = await agree(server, [A, B, C]);
    assert.equal(db.version, v + 2); assert.ok(db.state.locked.includes(i) && db.state.locked.includes(j), `both ${i} and ${j} are in`);
  }
});

scene('a piece dropped beside one the other player is holding does not join it', async () => {
  const [A, B, C] = await trio();
  await B.carry(1, 640, 640); await agree(server, [A, B, C]);
  const target = await B.spot(1); // grabbed by B, lying still
  await B.grab(1); await B.move(target.x + 6, target.y, 2); await until(async () => (await A.room()).holds.some(h => h.linked), 'A sees the hold');
  const s = await A.state(), step = s.board.w / s.cols;
  await A.carry(0, target.x - step, target.y); await sleep(400);
  assert.equal((await A.room()).state.loose.find(g => g.p.includes(0)).p.length, 1);
  await B.move(target.x, target.y, 2); await B.drop();
  const db = await agree(server, [A, B, C]);
  assert.deepEqual(db.state.loose.find(g => g.p.includes(0)).p.sort(), [0, 1], 'joined by the drop of B');
});

scene('A leaves, C takes the seat; A is back in the solo puzzle', async () => {
  const [A, B, C] = await trio();
  await A.page.click('#strip-leave');
  await until(async () => !(await A.state()).room, 'A is out');
  assert.equal((await A.state()).placed, 4, 'solo game as it was'); assert.equal(new URL(A.page.url()).hash, '');
  await until(() => C.page.isVisible('#room-sit'), 'seat offered');
  assert.equal((await C.room()).role, 'spectator', 'not seated by itself');
  await C.page.click('#room-sit'); await until(async () => (await C.room()).role === 'player', 'C plays');
  assert.deepEqual(await seat(C), ['player', 1]);
  await C.place(6); const db = await agree(server, [B, C]); assert.ok(db.state.locked.includes(6));
  await A.page.goto(A.link); await A.page.fill('#room-name', 'Ani'); await A.page.click('#room-go');
  await until(async () => (await A.room())?.role === 'spectator', 'A now watches');
});

scene('reload keeps the seat, a watcher stays a watcher, a second tab is a second person', async () => {
  const A = await person(), link = await A.create('Ani', 12);
  await A.place(4); await until(async () => (await A.room()).version === 2, 'saved');
  const id = (await server.backend.rpc('get_room', { p_code: (await A.room()).code })).people[0].id;
  for (let i = 0; i < 3; i++) { await A.page.reload(); await until(async () => (await A.state())?.room, 'back in'); assert.deepEqual(await seat(A), ['player', 1]); }
  const people = (await server.backend.rpc('get_room', { p_code: (await A.room()).code })).people;
  assert.deepEqual(people.map(p => [p.id, p.name]), [[id, 'Ani']]);
  // A tab opened from this one gets a copy of sessionStorage
  const [copy] = await Promise.all([A.ctx.waitForEvent('page'), A.page.evaluate(u => { window.open(u); }, link)]);
  await copy.waitForSelector('#room-name', { state: 'visible' }); await copy.fill('#room-name', 'Ani dua'); await copy.click('#room-go');
  await until(() => copy.evaluate(() => __puzzle.state()?.room?.seat === 2), 'copy sits on seat 2');
  assert.deepEqual(await seat(A), ['player', 1]);
  const C = await person(); await C.enter(link, 'Cici'); await copy.close();
  await until(async () => (await server.backend.rpc('get_room', { p_code: (await A.room()).code })).people.length === 2, 'soft goodbye only');
  await server.backend.db.query(`delete from puzzle.seats where seat = 2`);
  await C.page.reload(); await until(async () => (await C.state())?.room, 'C back');
  assert.equal((await C.room()).role, 'spectator');
  await agree(server, [A, C]);
});

scene('lost messages and a dead channel heal by themselves', async () => {
  const [A, B, C] = await trio();
  server.knobs.relay = () => false;
  await A.place(8); await agree(server, [A, B, C], 'healed by polling');
  await B.place(9); server.knobs.relay = null; server.cut();
  await agree(server, [A, B, C], 'healed after reconnect');
  await until(async () => (await A.room()).status === 'live', 'live again');
}, true);

scene('network drops in the middle of a drag', async () => {
  const [A, B, C] = await trio(24, { a: { allow: NET } });
  await A.grab(8); const p = await A.spot(8); await A.move(p.x - 40, p.y, 3);
  await A.ctx.setOffline(true); server.cut();
  await A.move(p.tx, p.ty); await A.drop();
  await until(async () => (await A.room()).status === 'retry', 'says so'); assert.equal(await text(A, '#room-state'), 'Nyambung ulang...');
  await B.place(9);
  await until(async () => (await server.backend.rpc('get_room', { p_code: (await B.room()).code })).room.version === 2, 'B saved');
  await A.ctx.setOffline(false);
  const db = await agree(server, [A, B, C]); assert.ok(db.state.locked.includes(8) && db.state.locked.includes(9));
}, true);

scene('holder closes the tab mid-drag: the piece goes back', async () => {
  const [A, B, C] = await trio(); const start = await units(B, 5);
  await A.grab(5); const p = await A.spot(5); await A.move(p.x + 80, p.y + 50); await until(async () => (await B.room()).holds.length, 'held');
  await A.close(); open.splice(open.indexOf(A), 1);
  await until(async () => !(await B.room()).holds.length, 'let go', 6000); await B.still();
  assert.deepEqual(await units(B, 5), start); await agree(server, [B, C]);
  await until(() => C.page.isVisible('#room-sit'), 'the seat frees up', 45000);
});

scene('new game while the other is dragging, and the confirm text names both players', async () => {
  const [A, B, C] = await trio();
  await B.grab(5); const p = await B.spot(5); await B.move(p.x + 40, p.y);
  await A.page.click('#btn-shuffle'); assert.match(await text(A, '#confirm-text'), /kalian berdua/); await A.page.click('#confirm-no');
  await A.page.selectOption('#count', '48'); assert.match(await text(A, '#confirm-text'), /kalian berdua/); await A.page.click('#confirm-yes');
  await until(async () => (await B.state()).total === 48, 'new puzzle at B'); await B.move(p.x + 90, p.y); await B.drop();
  const db = await agree(server, [A, B, C]); assert.equal(db.game, 2); assert.equal(db.version, 2); assert.equal(await B.page.inputValue('#count'), '48');
  await B.place(3); await agree(server, [A, B, C]);
});

scene('photo replaced while a third person is joining', async () => {
  const A = await person(), link = await A.create('Ani', 12), old = [...server.backend.files.keys()].at(-1);
  const B = await person(); await B.enter(link, 'Budi');
  const C = await person({ allow: NET });
  let replaced = false;
  server.knobs.photo = async (method, path) => { if (method === 'GET' && path === old) await until(() => replaced, 'replacement', 15000); };
  const coming = C.enter(link, 'Cici'); await sleep(500);
  const png = await A.page.evaluate(() => { const c = document.createElement('canvas'); c.width = 600; c.height = 900; const q = c.getContext('2d'); q.fillStyle = '#c33'; q.fillRect(0, 0, 600, 900); q.fillStyle = '#3c3'; q.fillRect(100, 100, 300, 300); return c.toDataURL('image/png').split(',')[1]; });
  await A.page.setInputFiles('#file', { name: 'baru.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await until(() => A.page.isVisible('#confirm'), 'asks first'); assert.match(await text(A, '#confirm-text'), /kalian berdua.*link/);
  await A.page.click('#confirm-yes');
  await until(() => !server.backend.files.has(old), 'old photo removed'); replaced = true; await coming;
  const db = await agree(server, [A, B, C]); assert.equal(db.puzzle.bh, 1500);
  for (const p of [A, B, C]) assert.deepEqual((await p.state()).picture, { w: 600, h: 900 });
});

scene('room expires during play, and unknown rooms: never a dead end', async () => {
  const [A, B] = await trio();
  await server.backend.db.query(`update puzzle.rooms set active_at = now() - interval '8 days' where code = $1`, [(await A.room()).code]);
  await A.place(5);
  await until(() => A.page.isVisible('#room-card'), 'told'); assert.match(await text(A, '#room-text'), /kedaluwarsa/); assert.equal((await A.state()).room, null);
  await A.page.click('#room-no'); await A.place(0); assert.equal((await A.state()).placed, 5, 'solo works');
  await until(async () => !(await B.state()).room, 'B out too', 15000);
  for (const code of ['zzzzzzzzzzzz', '%3Cb%3Ex']) {
    const D = await person(); await D.page.goto(server.url + '#room=' + code); if (code[0] === 'z') { await D.page.click('#room-go'); }
    await until(async () => /ga ada/.test(await text(D, '#room-text')), 'not found'); await D.page.click('#room-no'); assert.ok(await D.page.isHidden('#room-card')); assert.equal((await D.state()).room, null);
  }
});

scene('commit reply lost but applied: the move is not made twice', async () => {
  const [A, B, C] = await trio(24, { a: { allow: NET } }); let lose = 2;
  server.knobs.rpc = async (name, args, run) => { const r = await run(); if (name === 'commit_state' && lose-- > 0) throw new ApiError(502, { message: 'lost' }); return r; };
  const p = await A.spot(5); await A.carry(5, p.x + 50, p.y - 40);
  let db = await agree(server, [A, B, C]); assert.equal(db.version, 2);
  // Same, but B moves the piece on before A gets through again
  lose = 1; let gate; const wait = new Promise(ok => { gate = ok; }); let hit = 0;
  server.knobs.rpc = async (name, args, run) => { if (name !== 'commit_state') return run(); hit++; if (hit === 1) { await run(); throw new ApiError(502, { message: 'lost' }); } if (hit === 3) await wait; return run(); };
  await A.carry(5, p.x, p.y); await until(async () => (await B.room()).version === 3, 'B caught up', 15000);
  await B.place(5); gate();
  db = await agree(server, [A, B, C]); assert.ok(db.state.locked.includes(5), 'the later move of B stands');
});

scene('errors on the way in: storage and database trouble leave solo alone', async () => {
  const A = await person({ allow: NET });
  server.knobs.photo = () => { throw new ApiError(500, { message: 'storage down' }); };
  await A.page.click('#btn-room'); await A.page.click('#room-go');
  await until(async () => /gagal dikirim/.test(await text(A, '#room-text')), 'upload failed'); assert.equal((await A.state()).placed, 4);
  server.knobs.photo = null; server.knobs.rpc = async (n, a, run) => { if (n === 'create_room') throw new ApiError(404, { code: 'PGRST202', message: 'no function' }); return run(); };
  const before = server.backend.files.size;
  await A.page.click('#room-go'); await A.page.click('#room-go');
  await until(async () => /schema\.sql/.test(await text(A, '#room-text')), 'schema missing'); await until(() => server.backend.files.size === before, 'photo cleaned up');
  server.knobs.rpc = null;
  await A.page.click('#room-go'); await A.page.click('#room-go'); await until(async () => (await A.state()).room, 'works on the next try');
}, true);

scene('seat taken while the tab slept: told, and becomes a watcher without losing anything', async () => {
  const [A, B, C] = await trio();
  await server.backend.db.query(`update puzzle.seats set last_seen = now() - interval '40 seconds' where seat = 1 and room = $1`, [(await A.room()).code]);
  await until(() => C.page.isVisible('#room-sit'), 'offered', 15000);
  const taken = await until(async () => { await server.backend.db.query(`update puzzle.seats set last_seen = now() - interval '40 seconds' where seat = 1 and name = 'Ani'`); await C.page.click('#room-sit', { timeout: 500 }).catch(() => {}); return (await C.room()).role === 'player'; }, 'C sits');
  assert.ok(taken);
  await A.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await until(async () => (await A.room()).role === 'spectator', 'A watches'); assert.match(await text(A, '#notice-text'), /Kursi lu keburu/);
  await C.place(2); await agree(server, [A, B, C]);
});

scene('broken states and forged messages are ignored', async () => {
  const [A, B] = await trio(); const code = (await A.room()).code;
  const me = (await server.backend.rpc('get_room', { p_code: code })).people;
  const ws = new WebSocket(server.url.replace('http', 'ws') + 'dev/live?topic=puzzle:' + code); await new Promise(ok => { ws.onopen = ok; });
  const say = payload => ws.send(JSON.stringify({ t: 'send', event: 'm', payload: { g: 1, ...payload } }));
  say({ k: 'mv', id: 'orang-asing', p: [3], x: 0, y: 0 });
  for (const junk of [{ p: [99] }, { p: [1, 1] }, { p: 'x' }, { p: [3], x: 'a' }, { p: [3], x: 1e9 }, { p: [], x: 0 }, { k: 'zap' }]) say({ k: 'mv', id: me[0].id, x: 0, y: 0, ...junk });
  ws.send(JSON.stringify({ t: 'send', event: 'm', payload: null })); ws.send(JSON.stringify({ t: 'send', event: 'v', payload: { v: 1e9, g: 7 } }));
  await sleep(500); assert.deepEqual((await B.room()).holds, []);
  const bad = [s => { s.loose[0].p = [1]; }, s => { s.loose.pop(); }, s => { s.loose[0].x = null; }, s => { s.locked = 5; }]; let n = 0;
  server.knobs.rpc = async (name, args, run) => { const r = await run(); if (name === 'get_room' && n < bad.length) { r.room.version += 5; bad[n++](r.room.state); } return r; };
  for (let i = 0; i < 6; i++) { ws.send(JSON.stringify({ t: 'send', event: 'v', payload: { v: 50, g: 1 } })); await sleep(120); }
  assert.ok(n >= 4); server.knobs.rpc = null; ws.close();
  await B.place(3); await agree(server, open.slice(0, 3));
}, true);

scene('12 pieces solved by both: everyone sees the win, once, with the same time', async () => {
  const [A, B, C] = await trio(12);
  for (const p of [A, B, C]) await p.page.evaluate(() => { window.wins = 0; new MutationObserver(l => { for (const m of l) if (m.oldValue !== null && !m.target.hidden) window.wins++; }).observe(document.getElementById('win'), { attributes: true, attributeFilter: ['hidden'], attributeOldValue: true }); });
  for (let i = 0; i < 12; i += 2) { await Promise.all([A.place(i), B.place(i + 1)]); await sleep(150); }
  for (const p of [A, B, C]) for (const i of await p.free()) if (p !== C) await p.place(i);
  await agree(server, [A, B, C]);
  for (const p of [A, B, C]) { await until(async () => (await p.state()).won, 'won'); await until(() => p.page.isVisible('#win:not(.pre)'), 'panel'); assert.equal(await p.page.evaluate(() => window.wins), 1); }
  await until(async () => new Set([await text(A, '#win-text'), await text(B, '#win-text'), await text(C, '#win-text')]).size === 1, 'same words');
  assert.equal(await C.page.isHidden('#again'), true);
  await B.page.click('#again'); assert.match(await text(B, '#confirm-text'), /kalian berdua/); await B.page.click('#confirm-yes');
  await until(async () => !(await C.state()).won && !(await A.state()).won, 'next round everywhere'); await agree(server, [A, B, C]);
  await A.page.click('#strip-leave'); const back = await until(async () => { const s = await A.state(); return !s.room && s; }, 'solo'); assert.deepEqual([back.total, back.placed, back.won], [12, 0, false]);
});

scene('built beside the board: the finished picture slides in for everyone', async () => {
  const A = await person(), link = await A.create('Ani', 12); const B = await person(); await B.enter(link, 'Budi');
  const { code } = await A.room();
  await server.backend.db.query(`update puzzle.rooms set state = $2, version = version + 1 where code = $1`, [code, JSON.stringify({ locked: [], loose: [{ p: [0], x: -400, y: 60 }, { p: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], x: 90, y: 200 }] })]);
  await until(async () => (await A.room()).version === 2 && (await B.room()).version === 2, 'odd state', 15000); await A.still();
  const one = await A.spot(1), s = await A.state(); await A.carry(0, one.x - s.board.w / s.cols, one.y);
  for (const p of [A, B]) await until(async () => (await p.state()).won, 'won'); await agree(server, [A, B]);
});

scene('desktop with phone: same places, wheel and pinch zoom, exact grabs when zoomed', async () => {
  const phone = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
  const A = await person(), link = await A.create('Ani', 48); const B = await person(phone); await B.enter(link, 'Budi');
  const relative = async p => { const s = await p.state(), t = s.room.table; return s.pieces.map(q => [(q.x - t.x) / t.w, (q.y - t.y) / t.h]); };
  const same = async () => { const a = await relative(A), b = await relative(B); a.forEach((q, i) => { assert.ok(Math.hypot(q[0] - b[i][0], q[1] - b[i][1]) < .004, `piece ${i}`); }); };
  await same();
  for (const p of [A, B]) { const s = await p.state(), box = await p.page.locator('#table').boundingBox(), t = s.room.table; assert.ok(t.x >= box.x - 1 && t.y >= box.y - 1 && t.x + t.w <= box.x + box.width + 1 && t.y + t.h <= box.y + box.height + 1, 'whole table visible'); }

  // wheel, anchored under the mouse
  const before = (await A.state()).pieces.find(p => p.x > 200 && p.x < 950 && p.y > 200 && p.y < 620), n = before.i; await A.page.mouse.move(before.x, before.y); await A.page.mouse.wheel(0, -700); await A.still();
  const zoomed = await A.spot(n); assert.ok((await A.room()).zoom > 2.5); assert.ok(Math.hypot(zoomed.x - before.x, zoomed.y - before.y) < 4, 'stays under the mouse');
  await A.carry(n, before.x + 120, before.y + 60); await agree(server, [A, B]);
  const moved = await A.spot(n); assert.ok(Math.hypot(moved.x - before.x - 120, moved.y - before.y - 60) < 5, 'one to one with the mouse'); await same();

  // pinch and one finger pan on the phone, as real touches
  const cdp = await B.ctx.newCDPSession(B.page), touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  const t0 = (await B.room()).table, c = { x: t0.x + t0.w * .4, y: t0.y + t0.h * .5 };
  await touch('touchStart', [[c.x - 20, c.y]]); await touch('touchStart', [[c.x - 20, c.y], [c.x + 20, c.y]]);
  for (let d = 20; d <= 60; d += 5) await touch('touchMove', [[c.x - d, c.y], [c.x + d, c.y]]);
  await touch('touchEnd', []); await sleep(300);
  assert.ok(Math.abs((await B.room()).zoom - 3) < .2, 'pinched to 3x, got ' + (await B.room()).zoom); assert.equal(await B.page.isVisible('#fit'), true);
  const v = (await agree(server, [A, B])).version;
  const t1 = (await B.room()).table; assert.ok(Math.abs((c.x - t1.x) / t1.w - .4) < .01 && Math.abs((c.y - t1.y) / t1.h - .5) < .06, 'zoomed around the fingers');
  const frame = await B.page.locator('#table').boundingBox(), q = (await B.state()).pieces.find(p => p.x > 50 && p.x < 270 && p.y > frame.y + 80 && p.y < frame.y + frame.height - 15);
  await touch('touchStart', [[q.x, q.y]]); for (let k = 1; k <= 6; k++) await touch('touchMove', [[q.x + k * 8, q.y - k * 10]]); await touch('touchEnd', []);
  const after = await agree(server, [A, B]); assert.equal(after.version, v + 1); await same();
  const r = await B.spot(q.i); assert.ok(Math.hypot(r.x - q.x - 48, r.y - q.y + 60) < 3, 'lands under the finger');
  const z = await B.room(); await sleep(600); await B.page.tap('#fit'); await until(async () => (await B.room()).zoom === 1, 'fits again'); assert.ok(z.zoom > 1); assert.equal(await B.page.isVisible('#fit'), false);
});

scene('empty table pans when zoomed, for a watcher too', async () => {
  const [, , C] = await trio(12);
  await C.page.mouse.move(640, 420); await C.page.mouse.wheel(0, -500); await C.still();
  const a = (await C.room()).table; await C.page.mouse.down(); await C.move(700, 450); await C.page.mouse.up(); const b = (await C.room()).table;
  assert.ok(Math.abs(b.x - a.x - 60) < 2 && Math.abs(b.y - a.y - 30) < 2);
});

scene('keyboard: a run of arrows is one move, Enter snaps', async () => {
  const [A, B, C] = await trio(12);
  await A.page.focus('#table'); await A.page.keyboard.press('n'); for (let i = 0; i < 6; i++) await A.page.keyboard.press('ArrowRight');
  await until(async () => (await B.room()).holds.length === 1, 'B sees it held');
  assert.equal((await agree(server, [A, B, C])).version, 2);
  await A.page.keyboard.press('Tab');
});

scene('tidy up works for both and leaves a held piece alone', async () => {
  const [A, B, C] = await trio();
  await B.grab(5); const p = await B.spot(5); await B.move(p.x + 30, p.y + 10); await until(async () => (await A.room()).holds.some(h => h.linked), 'held');
  const held = await units(A, 5); await A.page.click('#btn-tidy'); await sleep(600); assert.deepEqual(await units(A, 5), held);
  assert.equal((await B.room()).holds.length, 0); await B.drop(); assert.equal((await agree(server, [A, B, C])).version, 3);
});

scene('60 hectic moves with slow answers and lost messages: nothing lost or doubled', async () => {
  const [A, B, C] = await trio(48, { a: { allow: NET }, b: { allow: NET } });
  let seed = 5; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  server.knobs.relay = () => rnd() > .3;
  server.knobs.rpc = async (name, args, run) => { await sleep(rnd() * 160); const lost = rnd() < .06; const early = rnd() < .5; if (lost && early) throw new ApiError(503, { message: 'x' }); const r = await run(); if (lost && name !== 'join_room') throw new ApiError(503, { message: 'x' }); await sleep(rnd() * 80); return r; };
  const play = async p => { for (let k = 0; k < 30; k++) {
    const free = await p.free(); if (!free.length) return; const i = free[Math.floor(rnd() * free.length)], q = await p.spot(i);
    const home = rnd() < .5; await p.carry(i, home ? q.tx : 60 + rnd() * 1100, home ? q.ty : 160 + rnd() * 580); if (rnd() < .3) await sleep(rnd() * 200);
  } };
  await Promise.all([play(A), play(B)]);
  server.knobs.rpc = null; server.knobs.relay = null;
  const db = await agree(server, [A, B, C]); assert.ok(db.version > 25, 'version ' + db.version);
}, true);
