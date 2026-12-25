import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

export const sleep = ms => new Promise(ok => setTimeout(ok, ms));
// Tests must never reach a real project, whatever config.js says
const args = ['--host-resolver-rules=MAP *.supabase.co ~NOTFOUND'];
export async function openBrowser() {
  for (const channel of ['chrome', 'msedge']) { try { return await chromium.launch({ channel, args }); } catch {} }
  throw new Error('Butuh Chrome atau Edge buat tes ini.');
}
export async function until(fn, what, ms = 12000) {
  const end = Date.now() + ms; let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() > end) throw new Error(`Timed out: ${what} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
    await sleep(50);
  }
}

// One person in their own browser context, with real mouse input
export class Person {
  static async open(browser, url, options = {}) {
    const { allow = [], ...rest } = options;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...rest }), p = new Person();
    p.ctx = ctx; p.errors = []; p.allow = allow; p.page = await ctx.newPage(); p.watch(p.page);
    await p.page.goto(url);
    await p.ready();
    return p;
  }
  watch(page) {
    page.on('pageerror', e => this.errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') { const t = m.text() + ' ' + (m.location().url || ''); if (!this.allow.some(r => r.test(t))) this.errors.push(m.type() + ': ' + t); } });
  }
  ready() { return until(() => this.state(), 'game on the table'); }
  state() { return this.page.evaluate(() => window.__puzzle.state()); }
  async room() { return (await this.state()).room; }
  still() { return until(async () => { const s = await this.state(); return !s.animating && s; }, 'animation done'); }
  async create(name, count) {
    if (count && String(count) !== await this.page.inputValue('#count')) await this.page.selectOption('#count', String(count));
    await this.page.click('#btn-room');
    await this.page.fill('#room-name', name); await this.page.click('#room-go');
    await until(() => this.page.isVisible('#room-link'), 'room made', 20000);
    this.link = await this.page.inputValue('#room-link');
    await this.page.click('#room-no'); await this.still();
    return this.link;
  }
  async enter(link, name) {
    await this.page.goto(link); await this.page.waitForSelector('#room-name', { state: 'visible' });
    await this.page.fill('#room-name', name); await this.page.click('#room-go');
    await until(() => this.room(), name + ' is in'); await until(() => this.page.isHidden('#room-card'), 'card closed'); await this.still();
  }
  async spot(i) { const s = await this.state(); return s.pieces[i]; }
  // Middle of the piece on screen, where the mouse can take it
  async grab(i) { const p = await this.spot(i); await this.page.mouse.move(p.x, p.y); await this.page.mouse.down(); return p; }
  move(x, y, steps = 8) { return this.page.mouse.move(x, y, { steps }); }
  drop() { return this.page.mouse.up(); }
  async carry(i, x, y) { await this.grab(i); await this.move(x, y); await this.drop(); }
  async place(i) { const p = await this.grab(i); await this.move(p.tx, p.ty); await this.drop(); }
  async free() { return (await this.state()).pieces.filter(p => !p.locked).map(p => p.i); }
  close() { return this.ctx.close(); }
}

const sorted = s => ({ locked: [...s.locked].sort((a, b) => a - b), loose: s.loose.map(g => ({ p: [...g.p].sort((a, b) => a - b), x: g.x, y: g.y })) });
export function complete(state, n) {
  const all = [...state.locked, ...state.loose.flatMap(g => g.p)].sort((a, b) => a - b);
  assert.deepEqual(all, Array.from({ length: n }, (_, i) => i), 'every piece exactly once');
}
// Everybody shows exactly what the database has, with nothing left to send
export async function agree(server, people, what = 'everyone agrees') {
  const code = (await people[0].room()).code;
  const row = await until(async () => {
    const db = (await server.backend.rpc('get_room', { p_code: code })).room;
    for (const p of people) {
      const r = await p.room();
      if (!r || r.queue || r.version !== db.version || r.holds.length) return false;
      assert.deepEqual(sorted(r.state), sorted(db.state));
      assert.deepEqual(r.state.loose.map(g => g.p[0]), db.state.loose.map(g => g.p[0]), 'same stacking order');
    }
    return db;
  }, what, 20000);
  complete(row.state, row.puzzle.cols * row.puzzle.rows);
  return row;
}
export const quietConsole = people => { for (const p of people) assert.deepEqual(p.errors, []); };
