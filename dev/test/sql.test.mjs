import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeBackend, SCHEMA, BUCKET } from '../backend.mjs';

let b;
before(async () => { b = await makeBackend(); });
after(() => b.close());

const secret = () => [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
const PUZZLE = { seed: 7, want: 12, cols: 4, rows: 3, bh: 750, shape: 'wide' };
const loose = (n = 12) => ({ locked: [], loose: Array.from({ length: n }, (_, i) => ({ p: [i], x: i * 10, y: -i })) });
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
async function photo() { const { path } = await b.rpc('reserve_photo'); await b.upload(path, jpeg, 'image/jpeg'); return path; }
async function room(name = 'Ani') {
  const s = secret(), r = await b.rpc('create_room', { p_secret: s, p_name: name, p_photo: await photo(), p_puzzle: PUZZLE, p_state: loose() });
  return { s, r, code: r.room.code };
}
const join = (code, s, name = '', seat = true) => b.rpc('join_room', { p_code: code, p_secret: s, p_name: name, p_seat: seat });
const commit = (code, s, version, state, op = 'op-' + secret()) => b.rpc('commit_state', { p_code: code, p_secret: s, p_version: version, p_op: op, p_state: state });
const refused = (p, what) => assert.rejects(p, e => { assert.match(e.message, what); return true; });

test('creating a room: code, seat 1, nothing secret in the reply', async () => {
  const { s, r, code } = await room();
  assert.match(code, /^[0-9a-hjkmnp-tv-z]{12}$/);
  assert.deepEqual({ role: r.me.role, seat: r.me.seat }, { role: 'player', seat: 1 });
  assert.equal(r.room.version, 1);
  for (const reply of [r, await b.rpc('get_room', { p_code: code }), await join(code, secret(), 'Budi')]) {
    const text = JSON.stringify(reply);
    assert.ok(!text.includes(s) && !/secret|hash/.test(text));
  }
  const codes = new Set(); for (let i = 0; i < 300; i++) codes.add((await b.db.query('select puzzle.new_code() c')).rows[0].c);
  assert.equal(codes.size, 300);
});

test('third join becomes spectator', async () => {
  const { code } = await room();
  assert.equal((await join(code, secret())).me.seat, 2);
  const c = await join(code, secret(), 'Cici');
  assert.equal(c.me.role, 'spectator'); assert.equal(c.people.length, 2); assert.equal(c.room.code, code);
});

test('10 simultaneous joins give exactly 2 players', async () => {
  const { code, s } = await room();
  await b.rpc('leave_room', { p_code: code, p_secret: s });
  const all = await Promise.all(Array.from({ length: 10 }, () => join(code, secret())));
  assert.deepEqual(all.filter(x => x.me.role === 'player').map(x => x.me.seat).sort(), [1, 2]);
  assert.equal((await b.db.query('select count(*)::int n from puzzle.seats where room = $1', [code])).rows[0].n, 2);
});

test('stale seat is freed, but only when there is no empty one', async () => {
  const { code } = await room();
  await b.db.query(`update puzzle.seats set last_seen = now() - interval '31 seconds' where room = $1`, [code]);
  assert.equal((await join(code, secret())).me.seat, 2, 'the empty seat goes first');
  assert.equal((await join(code, secret())).me.seat, 1, 'then the quiet one');
  assert.equal((await join(code, secret())).me.role, 'spectator');
});

test('reclaim by secret, soft leave keeps the seat for a moment, hard leave frees it', async () => {
  const { code, s, r } = await room(); await join(code, secret(), 'Budi');
  const again = await join(code, s, 'Ani');
  assert.equal(again.me.id, r.me.id); assert.equal(again.me.seat, 1);
  await b.rpc('leave_room', { p_code: code, p_secret: s, p_soft: true });
  assert.equal((await join(code, secret())).me.role, 'spectator');
  assert.equal((await join(code, s)).me.id, r.me.id);
  await b.rpc('leave_room', { p_code: code, p_secret: s });
  const watching = await join(code, s, '', false);
  assert.equal(watching.me.role, 'spectator', 'p_seat false does not sit down');
  assert.equal((await join(code, secret())).me.seat, 1);
});

test('only a seated player can commit or start over', async () => {
  const { code, s } = await room(); await join(code, secret()); const viewer = secret(); await join(code, viewer);
  for (const who of [viewer, secret()]) {
    const x = await commit(code, who, 1, loose()); assert.equal(x.ok, false); assert.equal(x.reason, 'not_player');
    const y = await b.rpc('new_game', { p_code: code, p_secret: who, p_game: 1, p_puzzle: PUZZLE, p_state: loose() }); assert.equal(y.reason, 'not_player');
  }
  assert.equal((await commit(code, s, 1, loose())).version, 2);
});

test('compare and swap: stale version refused with the current state, repeated op is harmless', async () => {
  const { code, s } = await room(), s2 = secret(); await join(code, s2);
  const moved = loose(); moved.loose[3].x = 555.555;
  const a = await commit(code, s, 1, moved, 'op-a'); assert.equal(a.version, 2); assert.equal(a.clock.on, true);
  const late = await commit(code, s2, 1, loose(), 'op-b');
  assert.equal(late.ok, false); assert.equal(late.reason, 'stale'); assert.equal(late.room.version, 2); assert.equal(late.room.state.loose[3].x, 555.56);
  const again = await commit(code, s, 1, moved, 'op-a');
  assert.equal(again.ok, true); assert.equal(again.reason, 'repeat'); assert.equal(again.room.version, 2);
  const both = await Promise.all([commit(code, s, 2, moved), commit(code, s2, 2, moved)]);
  assert.deepEqual(both.map(x => x.ok).sort(), [false, true]);
});

test('finishing stops the clock and refuses later moves; new_game resets, second one is stale', async () => {
  const { code, s } = await room(), done = { locked: Array.from({ length: 12 }, (_, i) => i), loose: [] };
  const w = await commit(code, s, 1, done); assert.equal(w.clock.on, false);
  assert.equal((await commit(code, s, 2, loose())).reason, 'stale');
  const args = { p_code: code, p_secret: s, p_game: 1, p_puzzle: { ...PUZZLE, want: 24, cols: 6, rows: 4 }, p_state: loose(24) };
  const n = await b.rpc('new_game', args); assert.equal(n.room.game, 2); assert.equal(n.room.version, 3); assert.deepEqual(n.clock, { on: false, ms: 0 });
  assert.equal((await b.rpc('new_game', args)).reason, 'stale');
});

test('anon cannot touch the tables or the helpers', async () => {
  const { code } = await room();
  for (const t of ['rooms', 'seats', 'photos']) for (const q of [`select * from puzzle.${t}`, `insert into puzzle.${t} default values`, `delete from puzzle.${t}`,
    `update puzzle.${t} set ${{ rooms: 'version = 9', seats: `name = 'x'`, photos: 'used = false' }[t]}`]) await refused(b.asAnon(tx => tx.query(q)), /permission denied/);
  await refused(b.asAnon(tx => tx.query('select puzzle.people($1)', [code])), /permission denied/);
  // Even with the grants slipped back in, row level security shows nothing
  await b.db.transaction(async tx => {
    await tx.exec('grant all on all tables in schema puzzle to anon; set local role anon');
    assert.equal((await tx.query('select * from puzzle.rooms')).rows.length, 0);
    assert.equal((await tx.query('delete from puzzle.seats')).affectedRows, 0);
    await tx.rollback();
  });
  const open = (await b.db.query(`select n.nspname || '.' || p.proname f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'puzzle') and has_function_privilege('anon', p.oid, 'execute') order by 1`)).rows.map(r => r.f);
  assert.deepEqual(open, ['public.commit_state', 'public.create_room', 'public.get_room', 'public.heartbeat', 'public.join_room', 'public.leave_room', 'public.new_game', 'public.reserve_photo', 'puzzle.photo_open', 'puzzle.photo_orphan']);
  const loosePath = (await b.db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'puzzle')
    and (p.proconfig is null or not p.proconfig::text like '%search_path=%')`)).rows;
  assert.deepEqual(loosePath, [], 'every function pins search_path');
});

test('malformed and oversized input is refused', async () => {
  const { code, s } = await room(), base = loose();
  const bad = {
    missing: { ...base, loose: base.loose.slice(1) }, twice: { ...base, loose: [...base.loose.slice(1), { p: [1], x: 0, y: 0 }] },
    'both sides': { locked: [0], loose: base.loose }, range: { ...base, loose: [...base.loose.slice(1), { p: [12], x: 0, y: 0 }] }, fraction: { ...base, loose: [...base.loose.slice(1), { p: [0.5], x: 0, y: 0 }] },
    empty: { ...base, loose: [...base.loose, { p: [], x: 0, y: 0 }] }, text: { ...base, loose: [...base.loose.slice(1), { p: [0], x: '1', y: 0 }] }, far: { ...base, loose: [...base.loose.slice(1), { p: [0], x: 1e9, y: 0 }] },
    'no x': { ...base, loose: [...base.loose.slice(1), { p: [0], y: 0 }] }, 'no locked': { loose: base.loose }, list: [], text2: 'x', huge: { ...base, junk: 'x'.repeat(70000) }
  };
  for (const [name, state] of Object.entries(bad)) await assert.rejects(commit(code, s, 1, state), /bad_input: state/, name);
  await assert.rejects(commit(code, s, 1, null), /bad_input/);
  assert.equal((await b.rpc('get_room', { p_code: code })).room.version, 1);
  const make = over => b.rpc('create_room', { p_secret: secret(), p_name: '', p_photo: 'x', p_puzzle: PUZZLE, p_state: base, ...over });
  await refused(make({ p_puzzle: { ...PUZZLE, cols: 32, rows: 32 } }), /bad_input: grid/); await refused(make({ p_puzzle: { ...PUZZLE, want: 13 } }), /bad_input: want/);
  await refused(make({ p_puzzle: { ...PUZZLE, seed: -1 } }), /bad_input: seed/); await refused(make({ p_puzzle: { ...PUZZLE, bh: 9000 } }), /bad_input: bh/);
  await refused(make({ p_puzzle: { ...PUZZLE, shape: 'x' } }), /bad_input: shape/); await refused(make({ p_puzzle: null }), /bad_input: puzzle/);
  await refused(make({ p_name: 'x'.repeat(21) }), /bad_input/); await refused(make({ p_secret: 'short' }), /bad_input: secret/); await refused(make({}), /bad_input: photo/);
  await refused(join(code, secret(), 'x'.repeat(21)), /bad_input: name/); await refused(join(code, null), /bad_input: secret/);
  const j = await join(code, secret(), ' \u202eBu\u0007di<b> '); assert.equal(j.people[1].name, 'Budi<b>');
  const extra = await commit(code, s, 1, { ...base, junk: 1 }); assert.equal(extra.ok, true);
  assert.deepEqual(Object.keys((await b.rpc('get_room', { p_code: code })).room.state).sort(), ['locked', 'loose']);
});

test('photos: reserved path only, no overwrite, not listable, removable once unused', async () => {
  const { code, s, r } = await room(), old = r.room.photo;
  await refused(b.upload('mine.jpg', jpeg, 'image/jpeg'), /row-level security/);
  await refused(b.upload(old, jpeg, 'image/jpeg'), /row-level security|duplicate/);
  const { path } = await b.rpc('reserve_photo');
  await refused(b.upload(path, jpeg, 'image/png'), /mime/); await refused(b.upload(path, Buffer.alloc(2097153), 'image/jpeg'), /size/);
  await b.upload(path, jpeg, 'image/jpeg'); await refused(b.upload(path, jpeg, 'image/jpeg'), /duplicate/);
  for (const op of ['storage.object.list', 'storage.object.list_v2', '']) assert.equal((await b.asAnon(tx => tx.query('select * from storage.objects'), op)).rows.length, 0);
  assert.equal((await b.asAnon(tx => tx.query(`update storage.objects set name = 'x' returning *`), 'storage.object.move')).rows.length, 0);
  assert.equal((await b.remove(old)).length, 0, 'in use');
  await b.rpc('new_game', { p_code: code, p_secret: s, p_game: 1, p_puzzle: PUZZLE, p_state: loose(), p_photo: path });
  assert.equal((await b.remove(old)).length, 1); assert.equal((await b.remove(path)).length, 0);
  await refused(b.upload(old, jpeg, 'image/jpeg'), /row-level security/);
  await refused(b.rpc('new_game', { p_code: code, p_secret: s, p_game: 2, p_puzzle: PUZZLE, p_state: loose(), p_photo: path }), /bad_input: photo/);
  const bucket = (await b.db.query('select * from storage.buckets where id = $1', [BUCKET])).rows[0];
  assert.equal(Number(bucket.file_size_limit), 2097152); assert.deepEqual(bucket.allowed_mime_types, ['image/jpeg']);
});

test('rooms expire after 7 days and the number of rooms is capped', async () => {
  const { code, s } = await room();
  await b.db.query(`update puzzle.rooms set active_at = now() - interval '8 days' where code = $1`, [code]);
  for (const x of [b.rpc('get_room', { p_code: code }), join(code, s), b.rpc('heartbeat', { p_code: code, p_secret: s }), commit(code, s, 1, loose())]) assert.equal((await x).reason, 'gone');
  await room();
  assert.equal((await b.db.query('select 1 from puzzle.rooms where code = $1', [code])).rows.length, 0);
  assert.equal((await b.db.query('select 1 from puzzle.seats where room = $1', [code])).rows.length, 0);
  await b.db.query(`insert into puzzle.rooms (code, photo, puzzle, state) select puzzle.new_code(), 'fill-' || i, '{}', '{}' from generate_series(1, 200) i`);
  const path = (await b.rpc('reserve_photo')).path;
  await refused(b.rpc('create_room', { p_secret: secret(), p_name: '', p_photo: path, p_puzzle: PUZZLE, p_state: loose() }), /room_limit/);
  await b.db.query(`delete from puzzle.rooms where photo like 'fill-%'`);
});

test('script runs again without error and keeps the rooms', async () => {
  const { code } = await room();
  await b.db.exec(SCHEMA); await b.db.exec(SCHEMA);
  assert.equal((await b.rpc('get_room', { p_code: code })).ok, true);
  assert.equal((await b.db.query(`select count(*)::int n from pg_policies where schemaname = 'storage'`)).rows[0].n, 3);
});
