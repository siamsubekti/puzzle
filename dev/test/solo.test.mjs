import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { Person, openBrowser, quietConsole, sleep, until } from './helpers.mjs';

// The files the way a plain static host serves them, but never the real config.js: that one may point at a live project
const EMPTY = { supabaseUrl: '', supabaseKey: '' };
let site, browser;
before(async () => { site = await startServer({ plain: true, config: EMPTY }); browser = await openBrowser(); });
after(async () => { await browser.close(); await site.close(); });
const solo = (name, run) => test(name, { timeout: 90000 }, run);
const picture = (p, w, h) => p.page.evaluate(([w, h]) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const q = c.getContext('2d'); q.fillStyle = '#27a'; q.fillRect(0, 0, w, h); q.fillStyle = '#fc3'; q.fillRect(0, 0, w / 2, h / 2); return c.toDataURL('image/jpeg').split(',')[1]; }, [w, h]);

solo('merge, lock, reload, resize, tidy, reshuffle, full solve', async () => {
  const p = await Person.open(browser, site.url);
  assert.equal((await p.state()).placed, 4);
  await p.place(0); assert.equal((await p.state()).placed, 5);
  const free = (await p.free()).filter(i => i % 6 < 5), i = free.find(k => free.includes(k + 1)), s = await p.state(), q = s.pieces[i + 1];
  await p.carry(i, q.x - s.board.w / s.cols, q.y); const t = await p.state(); assert.equal(t.pieces[i].group, t.pieces[i + 1].group, 'joined'); assert.equal(t.linked, 7);
  await sleep(400); await p.page.reload(); await p.ready(); const u = await p.state();
  assert.equal(u.placed, 5); assert.equal(u.linked, 7); u.pieces.forEach((a, k) => assert.ok(Math.hypot(a.x - t.pieces[k].x, a.y - t.pieces[k].y) < 1.5));
  await p.page.setViewportSize({ width: 375, height: 812 }); await sleep(300); assert.equal((await p.state()).linked, 7);
  await p.page.setViewportSize({ width: 1280, height: 800 }); await sleep(300); await p.page.click('#btn-tidy'); await p.still(); assert.equal((await p.state()).linked, 7);
  for (const k of await p.free()) if (!(await p.spot(k)).locked) await p.place(k);
  await until(async () => (await p.state()).won, 'won'); await until(() => p.page.isVisible('#win:not(.pre)'), 'panel');
  await p.page.click('#again'); await p.still(); assert.equal((await p.state()).placed, 0); quietConsole([p]); await p.close();
});

solo('own photo survives a reload, and a room code in the address without a backend is no trap', async () => {
  const p = await Person.open(browser, site.url);
  await p.page.setInputFiles('#file', { name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(await picture(p, 900, 600), 'base64') });
  await until(async () => !(await p.state()).sample, 'photo in'); await p.still(); await p.place(2); await sleep(500);
  await p.page.reload(); await p.ready(); const s = await p.state(); assert.equal(s.sample, false); assert.equal(s.placed, 1); assert.deepEqual(s.picture, { w: 900, h: 600 });
  await p.page.click('#btn-room'); assert.match(await p.page.textContent('#room-text'), /belum disambungin ke Supabase/); await p.page.click('#room-no');
  await p.page.goto(site.url + '#room=abcdefgh1234'); await until(() => p.page.isVisible('#room-card'), 'explained'); await p.page.click('#room-no');
  await p.place(3); assert.equal((await p.state()).placed, 2); assert.equal(new URL(p.page.url()).hash, ''); quietConsole([p]); await p.close();
});

solo('works from a file, and when config.js and net.js are missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puzzle-'));
  try {
    for (const f of ['index.html', 'net.js']) await copyFile(fileURLToPath(new URL('../../' + f, import.meta.url)), join(dir, f));
    await writeFile(join(dir, 'config.js'), `window.PUZZLE_CONFIG = ${JSON.stringify(EMPTY)};`);
    const p = await Person.open(browser, pathToFileURL(join(dir, 'index.html')).href); await p.place(0); assert.equal((await p.state()).placed, 5); quietConsole([p]); await p.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
  const ctx = await browser.newContext(), q = new Person(); q.ctx = ctx; q.page = await ctx.newPage(); await ctx.route(/(net|config)\.js/, r => r.abort());
  await q.page.goto(site.url); await q.ready(); await q.page.click('#btn-room'); assert.match(await q.page.textContent('#room-text'), /belum disambungin/); await q.page.click('#room-no'); await q.place(0); assert.equal((await q.state()).placed, 5); await q.close();
});

solo('no overflow and no small targets at 360, 375, 720 and 1280, light and dark', async () => {
  const p = await Person.open(browser, site.url);
  for (const colorScheme of ['light', 'dark']) for (const width of [360, 375, 720, 1280]) {
    await p.page.emulateMedia({ colorScheme }); await p.page.setViewportSize({ width, height: 800 }); await sleep(200);
    for (const card of [false, true]) {
      if (card) await p.page.click('#btn-room');
      assert.deepEqual(await p.page.evaluate(() => [...document.querySelectorAll('.top *, .tools *, #room-card *')].filter(e => { const r = e.getBoundingClientRect(); return r.width && !e.closest('.sr') && (r.left < -.5 || r.right > innerWidth + .5 || (e.matches('.btn, select, input:not([type=file])') && r.height < 44)); }).map(e => e.id || e.className)), [], `${width} ${colorScheme}`);
      if (card) await p.page.click('#room-no');
    }
  }
  quietConsole([p]); await p.close();
});
