/* Main bareng: room client plus the two backends it can talk to (Supabase, or the local dev server).
 * The game itself lives in index.html and is only reached through the hooks passed to create/join:
 *   picture(blob)          decode a downloaded photo, resolves to a canvas
 *   load(room, ops, pic)   show this server state with my unsent moves on top; refresh op.snap; false = bad data
 *   move(msg)              somebody else grabbed, moved or let go of pieces
 *   people(), saved()      seats, roles or clock changed; my move is in the database
 *   lost(op)               my move could not be saved
 *   status(s)              'live' | 'retry' | 'slow' (saving works, live movement does not)
 *   gone(why)              the room is over for us: 'gone' or 'setup'
 */
(() => {
'use strict';
const BUCKET = 'puzzle-photos';
// Pinned build; the hash makes the browser refuse anything else
const SDK = {
  src: 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js',
  integrity: 'sha384-52qrr4g2otI6DO3GY9aVkrMvpcIQmZsUFXzMF3SqV/x7cWDxfdXmNBaNj1lio1MV'
};
const CODE = /^[0-9a-hjkmnp-tv-z]{12}$/;
const BEAT = 10000, BEAT_FAST = 3000, TRIES = 5;

const cfg = window.PUZZLE_CONFIG || {};
const url = String(cfg.supabaseUrl || '').trim().replace(/\/+$/, ''), key = String(cfg.supabaseKey || '').trim();
const isDev = window.PUZZLE_DEV_BACKEND === true; // set by dev/server.mjs in its own config.js, never by the address

class NetError extends Error { constructor(code, detail) { super(detail || code); this.code = code; } }
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
const inTime = (promise, ms, code = 'net') => { let t; return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new NetError(code, 'timeout')), ms); })]).finally(() => clearTimeout(t)); };
const hex = bytes => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, '0')).join('');

/* --------------------------- Config check --------------------------- */
function keyRole(k) { // role inside an old style JWT key
  try { return JSON.parse(atob(k.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role; } catch { return null; }
}
function checkConfig() {
  if (isDev) return 'ok';
  if (/^sb_secret_/i.test(key) || (key.startsWith('eyJ') && keyRole(key) !== 'anon')) return 'secret';
  if (!url || !key) return 'unset';
  if (!/^https:\/\/[^/]+$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) return 'url';
  return 'ok';
}

/* ----------------------------- Backends -----------------------------
 * rpc(name, args), leaveNow(args), uploadPhoto(path, blob), photoUrl(path), removePhoto(path),
 * channel(topic, key, { message(event, payload), presence(list), status(ready) }) -> { send, track, close }
 * -------------------------------------------------------------------- */
function rpcError(status, body) {
  const text = String((body && body.message) || ''), code = body && body.code;
  if (!status || status === 408 || status === 429 || status >= 500) return new NetError('net', text);
  if (/room_limit|photo_limit/.test(text)) return new NetError('full', text);
  if (/bad_input/.test(text)) return new NetError('input', text);
  if (status === 404 || code === 'PGRST202' || code === '42501') return new NetError('setup', text);
  return new NetError(status === 401 || status === 403 ? 'key' : 'setup', text);
}

function devBackend() {
  const at = p => new URL(p, location.href.split('#')[0]).href;
  const call = async (path, init, ms = 9000) => {
    const stop = new AbortController(), t = setTimeout(() => stop.abort(), ms);
    try {
      const r = await fetch(at(path), { ...init, signal: stop.signal }).catch(e => { throw new NetError('net', e.message); });
      const body = await r.json().catch(() => null);
      if (!r.ok) throw rpcError(r.status, body);
      return body;
    } finally { clearTimeout(t); }
  };
  const post = args => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
  return {
    rpc: (name, args) => call('dev/rpc/' + name, post(args)),
    leaveNow: args => { fetch(at('dev/rpc/leave_room'), { ...post(args), keepalive: true }).catch(() => {}); },
    uploadPhoto: (path, blob) => call('dev/photo/' + path, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: blob }, 45000),
    photoUrl: path => at('dev/photo/' + path),
    removePhoto: path => call('dev/photo/' + path, { method: 'DELETE' }),
    channel(topic, who, on) {
      let ws, meta = null, dead = false, timer = 0;
      const open = () => {
        if (dead) return;
        ws = new WebSocket(at('dev/live?topic=' + encodeURIComponent(topic)).replace(/^http/, 'ws'));
        ws.onopen = () => { if (meta) track(meta); on.status(true); };
        ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'presence') on.presence(m.list); else on.message(m.event, m.payload); };
        ws.onclose = () => { if (dead) return; on.status(false); timer = setTimeout(open, 700); };
      };
      const put = m => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
      const track = m => { meta = m; put({ t: 'track', meta: m }); };
      open();
      return { send: (event, payload) => put({ t: 'send', event, payload }), track, close() { dead = true; clearTimeout(timer); ws.close(); } };
    }
  };
}

let sdk = null;
function loadSdk() {
  return sdk || (sdk = new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = SDK.src; s.integrity = SDK.integrity; s.crossOrigin = 'anonymous';
    s.onload = () => window.supabase ? ok(window.supabase) : no(new NetError('sdk'));
    s.onerror = () => { s.remove(); no(new NetError('sdk')); };
    document.head.append(s);
  }).catch(e => { sdk = null; throw e; }));
}
async function supabaseBackend() {
  const lib = await inTime(loadSdk(), 20000, 'sdk');
  const db = lib.createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const files = () => db.storage.from(BUCKET);
  return {
    async rpc(name, args) {
      const stop = new AbortController(), t = setTimeout(() => stop.abort(), 9000);
      try {
        const { data, error, status } = await db.rpc(name, args).abortSignal(stop.signal);
        if (error) throw rpcError(status, error);
        return data;
      } catch (e) { throw e instanceof NetError ? e : new NetError('net', e.message); }
      finally { clearTimeout(t); }
    },
    leaveNow(args) { // supabase-js cannot send a request that outlives the page
      const headers = { 'content-type': 'application/json', apikey: key };
      if (key.startsWith('eyJ')) headers.authorization = 'Bearer ' + key;
      fetch(url + '/rest/v1/rpc/leave_room', { method: 'POST', headers, body: JSON.stringify(args), keepalive: true }).catch(() => {});
    },
    async uploadPhoto(path, blob) {
      const { error } = await inTime(files().upload(path, blob, { contentType: 'image/jpeg', cacheControl: '3600', upsert: false }), 45000);
      if (error) throw new NetError('upload', error.message);
    },
    photoUrl: path => files().getPublicUrl(path).data.publicUrl,
    async removePhoto(path) { const { error } = await files().remove([path]); if (error) throw new NetError('upload', error.message); },
    channel(topic, who, on) {
      let ch = null, meta = null, ready = false, dead = false, timer = 0;
      const open = async () => {
        if (ch) { const old = ch; ch = null; await db.removeChannel(old).catch(() => {}); }
        if (dead) return;
        const mine = ch = db.channel(topic, { config: { broadcast: { self: false, ack: false }, presence: { key: who } } });
        for (const event of ['v', 'm']) mine.on('broadcast', { event }, m => { if (mine === ch) on.message(event, m.payload); });
        mine.on('presence', { event: 'sync' }, () => { if (mine === ch) on.presence(Object.values(mine.presenceState()).flat()); });
        mine.subscribe(status => {
          if (mine !== ch || dead) return;
          ready = status === 'SUBSCRIBED'; clearTimeout(timer);
          if (ready) { if (meta) mine.track(meta); } else timer = setTimeout(open, 8000); // supabase-js retries by itself first
          on.status(ready);
        });
      };
      open();
      return {
        send(event, payload) { if (ready) ch.send({ type: 'broadcast', event, payload }); }, // not ready would mean one HTTP request per message
        track(m) { meta = m; if (ready) ch.track(m); },
        close() { dead = true; ready = false; clearTimeout(timer); if (ch) db.removeChannel(ch).catch(() => {}); }
      };
    }
  };
}
let backend = null;
async function getBackend() {
  const state = checkConfig();
  if (state !== 'ok') throw new NetError(state);
  return backend || (backend = isDev ? devBackend() : await supabaseBackend());
}

/* ------------------------------- Room ------------------------------- */
class Room {
  constructor(back, hooks, code, secret) {
    Object.assign(this, { back, hooks, code, secret, me: { role: 'spectator' }, people: [], watchers: 0, tabs: 1, version: 0, game: 0, photo: null, clock: { ms: 0, on: false, at: 0 } });
    this.queue = []; this.local = null; this.closed = false; this.pumping = false; this.need = false;
    this.seq = 0; this.seen = 0; this.reachable = true; this.ready = false; this.fails = 0; this.wake = null; this.beating = false; this.slowSince = 0; this.shown = 'live';
  }

  // Every call goes through here, so an old reply can never overwrite newer facts about the seats
  async rpc(name, args) {
    const n = ++this.seq;
    let res;
    try { res = await this.back.rpc(name, args); }
    catch (e) { if (e.code === 'net') this.reach(false); throw e; }
    this.reach(true);
    if (!this.closed && n > this.seen) { this.seen = n; this.facts(res); }
    return res;
  }
  facts(res) {
    const was = this.me.role;
    if (res.clock) this.clock = { ms: res.clock.ms, on: res.clock.on, at: performance.now() };
    if (res.people) this.people = res.people;
    if (res.me) this.me = res.me;
    if (was !== this.me.role && this.channel) this.channel.track(this.card());
    if (this.channel) this.hooks.people(was !== this.me.role ? was : null);
  }
  card() { return { r: this.me.role === 'player' ? 'p' : 's' }; }
  async start(first) {
    this.facts(first);
    await this.apply(first.room, true);
    if (this.closed) throw new NetError('gone');
    if (this.version === 0) throw new NetError('photo');
    this.channel = this.back.channel('puzzle:' + this.code, hex(6), {
      message: (event, p) => { if (!this.closed) this.hear(event, p); },
      presence: list => { this.watchers = list.filter(x => x && x.r === 's').length; this.tabs = Math.max(1, list.length); this.hooks.people(null); this.beatSoon(300); },
      status: ready => { this.ready = ready; if (ready) this.poke(); this.report(); }
    });
    this.channel.track(this.card());
    this.slowSince = performance.now();
    this.beatSoon(4000); // soon, because the goodbye of a reloaded page may land after our join
    this.watch = setInterval(() => this.report(), 1000);
    this.hooks.people(null);
  }

  /* Connection state shown to the player */
  reach(ok) {
    if (ok) { this.fails = 0; if (!this.reachable && this.wake) this.wake(); } else this.fails++;
    this.reachable = ok; this.report();
  }
  report() {
    if (this.closed || !this.channel) return;
    if (this.ready) this.slowSince = 0; else if (!this.slowSince) this.slowSince = performance.now();
    const away = this.slowSince ? performance.now() - this.slowSince : 0;
    const s = !this.reachable ? 'retry' : away > 20000 ? 'slow' : away > 4000 ? 'retry' : 'live';
    if (s !== this.shown) { this.shown = s; this.hooks.status(s); }
  }
  pause(ms) { return new Promise(ok => { const t = setTimeout(done, ms); const self = this; function done() { clearTimeout(t); self.wake = null; ok(); } this.wake = done; }); }
  // Back online, tab visible again, channel back: look at everything now
  poke() { if (this.closed) return; this.need = true; if (this.wake) this.wake(); this.beatSoon(0); this.pump(); }

  beatSoon(ms) { clearTimeout(this.beatTimer); if (!this.closed) this.beatTimer = setTimeout(() => this.beat(), ms); }
  async beat() {
    if (this.closed || this.beating) return;
    this.beating = true;
    try {
      const res = await this.rpc('heartbeat', { p_code: this.code, p_secret: this.secret });
      if (!res.ok) return this.end('gone');
      if (res.version > this.version || res.game !== this.game) { this.need = true; this.pump(); }
    } catch (e) { if (e.code !== 'net') this.end('setup'); }
    finally { this.beating = false; this.beatSoon(this.reachable && this.ready ? BEAT : BEAT_FAST); }
  }

  /* One worker does all reading and writing of the game state, one request at a time */
  push(op) { op.id = hex(8); op.game = this.game; op.tries = 0; this.queue.push(op); this.pump(); }
  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed) {
        if (this.queue.length) await this.commit(this.queue[0]);
        else if (this.need) await this.pull();
        else break;
      }
    } catch (e) { console.error(e); this.end('setup'); }
    finally { this.pumping = false; if (this.idle) this.idle(); }
  }
  backoff() { return this.pause(Math.min(8000, 500 * 2 ** Math.min(5, this.fails))); }
  async commit(op) {
    if (!op.snap || op.game !== this.game) { this.queue.shift(); return; } // the move no longer applies
    let res;
    try { res = await this.rpc('commit_state', { p_code: this.code, p_secret: this.secret, p_version: this.version, p_op: op.id, p_state: op.snap }); }
    catch (e) {
      if (e.code === 'net') return this.backoff(); // same op id next time, so a lost reply cannot apply it twice
      if (e.code !== 'input') throw e;
      this.queue.shift(); this.hooks.lost(op); this.force = this.need = true; return;
    }
    if (this.closed) return;
    if (res.ok && !res.reason) {
      this.queue.shift(); this.version = res.version; this.say('v', { v: this.version, g: this.game }); this.hooks.saved(); return;
    }
    if (res.ok) this.queue.shift(); // already in there
    else if (res.reason === 'gone') return this.end('gone');
    else if (res.reason === 'not_player') this.queue = [];
    else if (++op.tries > TRIES) { this.queue.shift(); this.hooks.lost(op); }
    await this.apply(res.room, true);
  }
  async pull() {
    this.need = false;
    let res;
    try { res = await this.rpc('get_room', { p_code: this.code }); }
    catch (e) { if (e.code !== 'net') throw e; this.need = true; return this.backoff(); }
    if (this.closed) return;
    if (!res.ok) return this.end('gone');
    const force = this.force; this.force = false;
    await this.apply(res.room, force);
  }
  // Put a server state on the table, with my own unsent moves replayed on top
  async apply(room, force) {
    if (!force && room.game === this.game && room.version <= this.version) return;
    let pic = null;
    if (room.photo !== this.photo) {
      pic = await this.fetchPhoto(room.photo);
      if (this.closed) return;
      if (!pic) { // replaced again in the meantime, or the network is down: ask for the newest state
        this.photoFails = (this.photoFails || 0) + 1; this.force = this.need = true;
        if (this.version === 0) { if (this.photoFails > 4) return; await sleep(400); return this.pull(); }
        return this.pause(Math.min(8000, 500 * 2 ** Math.min(5, this.photoFails)));
      }
      this.photoFails = 0;
    }
    this.queue = this.queue.filter(op => op.game === room.game);
    if (!this.hooks.load(room, this.queue, pic)) { // never let bad data near the table
      console.warn('Ignored a broken room state', room.version);
      for (const op of this.queue) op.tries++;
      if (this.queue.length && this.queue[0].tries > TRIES) this.hooks.lost(this.queue.shift());
      if (this.version === 0) throw new NetError('setup');
      return;
    }
    this.version = room.version; this.game = room.game; this.photo = room.photo;
  }
  async fetchPhoto(path) {
    if (this.local && this.local.path === path) return this.local.pic;
    try {
      const r = await inTime(fetch(this.back.photoUrl(path)), 30000);
      return r.ok ? await this.hooks.picture(await inTime(r.blob(), 30000)) : null;
    } catch { return null; }
  }

  /* Messages from the others. Anyone with the link can send these, so they only ever move pictures
   * around for a moment; the database has the last word. */
  hear(event, p) {
    if (!p || typeof p !== 'object') return;
    if (event === 'v') {
      if (Number.isSafeInteger(p.v) && (p.v > this.version || p.g !== this.game)) { this.need = true; this.pump(); }
      return;
    }
    if (event !== 'm' || p.id === this.me.id) return;
    const from = this.people.find(x => x.id === p.id);
    if (!from) { const now = performance.now(); if (!(now - this.asked < 2000)) { this.asked = now; this.beatSoon(0); } return; }
    if (p.g === this.game) this.hooks.move({ k: p.k, p: p.p, x: p.x, y: p.y, id: from.id, seat: from.seat, name: from.name });
  }
  say(event, payload) { if (this.channel) this.channel.send(event, payload); }
  hold(k, p, x, y) { if (this.me.role === 'player') this.say('m', { k, p, x, y, id: this.me.id, g: this.game }); }
  // 15 messages a second, fewer when many people watch: the free plan counts every delivery, 100 a second in all
  get gap() { return Math.max(66, 25 * this.tabs); }

  /* Things the player asks for */
  async sit(name) {
    this.beating = true; // a heartbeat crossing this on the way could still say "spectator"
    try {
      const res = await this.rpc('join_room', { p_code: this.code, p_secret: this.secret, p_name: name, p_seat: true });
      if (!res.ok) this.end('gone');
      return this.me.role === 'player';
    } finally { this.beating = false; this.beatSoon(BEAT_FAST); }
  }
  // photo is null to keep the picture, or { blob, pic }
  async newGame(puzzle, state, photo) {
    let path = null; const old = this.photo;
    if (photo) { path = await sendPhoto(this.back, photo.blob); this.local = { path, pic: photo.pic }; }
    let res;
    try { res = await this.rpc('new_game', { p_code: this.code, p_secret: this.secret, p_game: this.game, p_puzzle: puzzle, p_state: state, p_photo: path }); }
    catch (e) { if (path) this.drop(path); this.poke(); throw e; } // still in use if the call did arrive: then the database keeps it
    if (!res.ok && path) this.drop(path);
    if (res.reason === 'gone') return this.end('gone');
    this.need = true; await this.pump();
    if (res.ok) { this.say('v', { v: res.room.version, g: res.room.game }); if (path) this.drop(old); }
    return res.ok;
  }
  drop(path) { this.back.removePhoto(path).catch(() => {}); }

  close() {
    this.closed = true; clearTimeout(this.beatTimer); clearInterval(this.watch);
    if (this.wake) this.wake();
    if (this.channel) this.channel.close();
  }
  end(why) { if (this.closed) return; this.close(); this.hooks.gone(why); }
  async leave() {
    if (this.pumping && this.reachable) await Promise.race([new Promise(ok => { this.idle = ok; }), sleep(2500)]); // let the last move land
    this.close();
    await inTime(this.back.rpc('leave_room', { p_code: this.code, p_secret: this.secret, p_soft: false }), 4000).catch(() => {});
  }
  leaveSoft() { if (!this.closed && this.me.role === 'player') this.back.leaveNow({ p_code: this.code, p_secret: this.secret, p_soft: true }); }
}

async function sendPhoto(back, blob) {
  const { path } = await back.rpc('reserve_photo', {});
  try { await back.uploadPhoto(path, blob); } catch (e) { back.removePhoto(path).catch(() => {}); throw new NetError(e.code === 'setup' ? 'setup' : 'upload', e.message); }
  return path;
}
async function create({ name, photo, puzzle, state, hooks }) {
  const back = await getBackend(), secret = hex(16), path = await sendPhoto(back, photo.blob);
  let first;
  try { first = await back.rpc('create_room', { p_secret: secret, p_name: name, p_photo: path, p_puzzle: puzzle, p_state: state }); }
  catch (e) { back.removePhoto(path).catch(() => {}); throw e; }
  const room = new Room(back, hooks, first.room.code, secret);
  room.local = { path, pic: photo.pic };
  return { room, first };
}
// seat false: look without sitting down, unless the secret still owns a seat
async function join({ code, name, secret, seat = true, hooks }) {
  const back = await getBackend(), mine = secret || hex(16);
  const first = await back.rpc('join_room', { p_code: code, p_secret: mine, p_name: name, p_seat: seat });
  if (!first.ok) throw new NetError('gone');
  return { room: new Room(back, hooks, code, mine), first };
}

/* ------------------------- This tab's identity -------------------------
 * Kept per tab, so a reload gets its seat back and a second tab is a second person. Duplicating a
 * tab copies sessionStorage, so ask the other tabs whether somebody is already using this identity. */
const SLOT = 'puzzle-room';
const tab = {
  load(code) { try { const t = JSON.parse(sessionStorage.getItem(SLOT)); return t && t.code === code && /^[0-9a-f]{32}$/.test(t.secret) ? t : null; } catch { return null; } },
  save(t) { try { sessionStorage.setItem(SLOT, JSON.stringify(t)); } catch {} },
  clear() { try { sessionStorage.removeItem(SLOT); } catch {} }
};
let radio = null, holding = null;
try {
  radio = new BroadcastChannel('puzzle-room');
  radio.addEventListener('message', e => { if (e.data && e.data.ask && e.data.ask === holding) radio.postMessage({ taken: holding }); });
} catch {}
const mark = secret => sum(secret);
function sum(s) { let h = 5381; for (const c of s) h = (h * 33 ^ c.charCodeAt(0)) >>> 0; return h.toString(36); } // only a label, the secret itself stays out of the radio
function claim(secret) { holding = secret ? mark(secret) : null; }
function isTaken(secret) {
  if (!radio) return Promise.resolve(false);
  return new Promise(ok => {
    const hear = e => { if (e.data && e.data.taken === mark(secret)) done(true); };
    const done = v => { clearTimeout(t); radio.removeEventListener('message', hear); ok(v); };
    const t = setTimeout(() => done(false), 180);
    radio.addEventListener('message', hear); radio.postMessage({ ask: mark(secret) });
  });
}

const normalCode = s => { const c = String(s || '').toLowerCase().replace(/o/g, '0').replace(/[il]/g, '1'); return CODE.test(c) ? c : null; };
window.PuzzleNet = Object.freeze({ checkConfig, create, join, normalCode, tab, claim, isTaken });
})();
