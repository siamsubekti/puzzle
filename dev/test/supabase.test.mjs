import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../server.mjs';
import { fakeSupabase } from './fake-supabase.mjs';
import { Person, agree, openBrowser, quietConsole, until } from './helpers.mjs';

// Loads the real supabase-js from the CDN, so this one needs internet
const KEY = 'sb_publishable_tes123';
let fake, browser; const sites = [];
before(async () => { fake = await fakeSupabase(KEY); browser = await openBrowser(); });
after(async () => { await browser.close(); await fake.close(); for (const s of sites) await s.close(); });

const host = async (supabaseUrl, supabaseKey) => { const s = await startServer({ plain: true, config: { supabaseUrl, supabaseKey } }); sites.push(s); return s.url; };
async function person(url) {
  const p = new Person(); p.ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } }); p.errors = []; p.allow = [/Failed to load resource/, /WebSocket/];
  p.page = await p.ctx.newPage(); p.watch(p.page); await p.page.goto(url); await p.ready(); return p;
}

test('the Supabase adapter plays a room through the real supabase-js', { timeout: 90000 }, async () => {
  const url = await host(fake.url, KEY), A = await person(url);
  assert.equal(await A.page.evaluate(() => typeof window.supabase), 'undefined', 'not loaded for solo');
  const link = await A.create('Ani', 12), B = await person(url), C = await person(url);
  await B.enter(link, 'Budi'); await C.enter(link, 'Cici');
  await until(async () => (await A.page.textContent('#watchers')) === '1 nonton', 'presence');
  assert.ok(fake.log.some(l => l.startsWith('join') && /"private":false/.test(l)), 'public channel');
  await A.grab(5); const p = await A.spot(5); await A.move(p.x - 80, p.y + 20);
  await until(async () => (await B.room()).holds.some(h => h.linked && h.name === 'Ani'), 'live movement through broadcast');
  await A.drop(); await agree(fake, [A, B, C]);
  fake.cut(); await B.place(3); await agree(fake, [A, B, C]); await until(async () => (await A.room()).status === 'live', 'channel comes back', 30000);
  const old = [...fake.backend.files.keys()][0];
  const jpg = await A.page.evaluate(() => { const c = document.createElement('canvas'); c.width = 500; c.height = 400; c.getContext('2d').fillRect(0, 0, 500, 200); return c.toDataURL('image/jpeg').split(',')[1]; });
  await A.page.setInputFiles('#file', { name: 'x.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpg, 'base64') }); await A.page.click('#confirm-yes');
  await until(async () => (await C.state()).picture.w === 500, 'new photo at the watcher'); await until(() => !fake.backend.files.has(old) && fake.backend.files.size === 1, 'old photo removed');
  await A.page.reload(); await until(async () => (await A.state())?.room, 'back'); assert.equal((await A.room()).seat, 1);
  await until(() => fake.log.includes('POST /rest/v1/rpc/leave_room'), 'goodbye from the closing page');
  await agree(fake, [A, B, C]); quietConsole([A, B, C]); for (const x of [A, B, C]) await x.close();
});

test('keys that do not belong in a browser are refused, and a wrong key is explained', { timeout: 60000 }, async () => {
  const jwt = role => 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ iss: 'supabase', role })).toString('base64url') + '.x';
  for (const key of ['sb_secret_abc', jwt('service_role')]) {
    const p = await person(await host(fake.url, key)), before = fake.log.length;
    await until(async () => /itu secret key/.test(await p.page.textContent('#room-text')) && await p.page.isVisible('#room-card'), 'warned right away');
    await p.page.click('#room-no'); await p.page.click('#btn-room'); assert.match(await p.page.textContent('#room-text'), /itu secret key/);
    assert.equal(fake.log.length, before, 'nothing was sent'); await p.page.click('#room-no'); await p.place(0); assert.equal((await p.state()).placed, 5); quietConsole([p]); await p.close();
  }
  const p = await person(await host(fake.url, 'sb_publishable_salah'));
  await p.page.click('#btn-room'); await p.page.click('#room-go'); await until(async () => /nolak key/.test(await p.page.textContent('#room-text')), 'wrong key'); await p.close();
  const q = await person(await host('http://127.0.0.1:9', KEY));
  await q.page.click('#btn-room'); await q.page.click('#room-go'); await until(async () => /ga bisa dihubungin/.test(await q.page.textContent('#room-text')), 'unreachable', 30000);
  await q.page.click('#room-no'); await q.place(0); assert.equal((await q.state()).placed, 5); await q.close();
});
