// Speaks just enough of Supabase's HTTP and Realtime protocols for the real supabase-js to talk to.
// It checks our Supabase adapter; it is no proof of how the hosted service behaves.
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { makeBackend, ApiError, BUCKET } from '../backend.mjs';

const read = req => new Promise(ok => { const parts = []; req.on('data', d => parts.push(d)); req.on('end', () => ok(Buffer.concat(parts))); });
function filePart(body, type) { // the unnamed file field of a multipart upload
  const mark = Buffer.from('--' + /boundary=(.+)$/.exec(type)[1]);
  for (let at = body.indexOf(mark); at >= 0;) {
    const next = body.indexOf(mark, at + mark.length); if (next < 0) return null;
    const part = body.subarray(at + mark.length + 2, next - 2), split = part.indexOf('\r\n\r\n'), head = part.subarray(0, split).toString();
    if (/filename=/.test(head)) return { body: part.subarray(split + 4), type: /content-type: (.+)/i.exec(head)[1].trim() };
    at = next;
  }
  return null;
}

export async function fakeSupabase(key) {
  const backend = await makeBackend(), log = [], topics = new Map(); let refs = 0;
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*, authorization, apikey, content-type, x-client-info, x-upsert, cache-control, x-supabase-api-version, content-profile, accept-profile, prefer, x-retry-count', 'access-control-allow-methods': '*' };
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname, body = await read(req);
    const send = (status, out, type = 'application/json') => { res.writeHead(status, { ...cors, 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(out) : out); };
    if (req.method === 'OPTIONS') return send(200, {});
    log.push(`${req.method} ${path}`);
    try {
      let m = path.match(/^\/storage\/v1\/object\/public\/puzzle-photos\/(.+)$/);
      if (m) { const f = backend.files.get(m[1]); return f ? send(200, f.body, f.type) : send(400, { message: 'Object not found' }); }
      if (req.headers.apikey !== key) return send(401, { message: 'Invalid API key' });
      if (key.startsWith('sb_') && req.headers.authorization && req.headers.authorization !== 'Bearer ' + key) return send(401, { message: 'bad authorization' });
      if ((m = path.match(/^\/rest\/v1\/rpc\/(\w+)$/))) return send(200, await backend.rpc(m[1], JSON.parse(body.toString() || '{}')));
      if ((m = path.match(/^\/storage\/v1\/object\/puzzle-photos\/(.+)$/)) && req.method === 'POST') {
        const f = /multipart/.test(req.headers['content-type']) ? filePart(body, req.headers['content-type']) : { body, type: req.headers['content-type'] };
        await backend.upload(m[1], f.body, f.type); return send(200, { Id: 'x', Key: `${BUCKET}/${m[1]}` });
      }
      if (path === '/storage/v1/object/puzzle-photos' && req.method === 'DELETE') { const out = []; for (const p of JSON.parse(body.toString()).prefixes) out.push(...await backend.remove(p)); return send(200, out); }
      send(404, { message: 'not found: ' + path });
    } catch (e) { if (!(e instanceof ApiError)) console.error(e); send(e.status || 500, e.body || { message: e.message }); }
  });

  const wss = new WebSocketServer({ server, path: '/realtime/v1/websocket' });
  wss.on('connection', ws => {
    const mine = new Map(); // topic -> { joinRef, key }
    const out = (joinRef, ref, topic, event, payload) => ws.send(JSON.stringify([joinRef, ref, topic, event, payload]));
    const everyone = (topic, fn) => { for (const c of topics.get(topic) || []) fn(c); };
    const leave = topic => {
      const me = mine.get(topic); if (!me) return;
      mine.delete(topic); topics.get(topic).delete(me);
      if (me.meta) everyone(topic, c => c.out(null, null, topic, 'presence_diff', { joins: {}, leaves: { [me.key]: { metas: [me.meta] } } }));
    };
    ws.on('message', (raw, binary) => {
      if (binary) { // user broadcast push: kind, five lengths, encoding, then the fields
        const [kind, jr, r, t, e, md] = raw, at = n => raw.subarray(o, o += n); let o = 7;
        if (kind !== 3) return;
        at(jr); at(r); const topic = at(t).toString(), event = at(e); at(md); const payload = raw.subarray(o), name = Buffer.from(topic);
        log.push('broadcast ' + event);
        const frame = Buffer.concat([Buffer.from([4, name.length, event.length, 0, raw[6]]), name, event, payload]);
        everyone(topic, c => { if (c.ws !== ws) c.ws.send(frame); }); return;
      }
      const [joinRef, ref, topic, event, payload] = JSON.parse(raw), ok = () => out(joinRef, ref, topic, 'phx_reply', { status: 'ok', response: event === 'phx_join' ? { postgres_changes: [] } : {} });
      if (event === 'phx_join') {
        log.push('join ' + JSON.stringify(payload.config));
        if (!topics.has(topic)) topics.set(topic, new Set());
        const me = { ws, out, key: payload.config.presence.key, meta: null }; mine.set(topic, me); topics.get(topic).add(me); ok();
        const state = {}; everyone(topic, c => { if (c.meta) state[c.key] = { metas: [c.meta] }; }); out(null, null, topic, 'presence_state', state);
      } else if (event === 'presence') {
        const me = mine.get(topic), old = me.meta; me.meta = { ...payload.payload, phx_ref: 'r' + ++refs }; ok();
        everyone(topic, c => c.out(null, null, topic, 'presence_diff', { joins: { [me.key]: { metas: [me.meta] } }, leaves: old ? { [me.key]: { metas: [old] } } : {} }));
      } else if (event === 'phx_leave') { ok(); leave(topic); } else ok();
    });
    ws.on('close', () => { for (const t of [...mine.keys()]) leave(t); });
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  return {
    url: `http://127.0.0.1:${server.address().port}`, backend, log, topics,
    cut: () => { for (const c of wss.clients) c.terminate(); },
    close: async () => { for (const c of wss.clients) c.terminate(); wss.close(); server.closeAllConnections(); await new Promise(ok => server.close(ok)); await backend.close(); }
  };
}
