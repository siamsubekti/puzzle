// DEV ONLY. npm run dev: serves the site with a local stand-in for Supabase.
// --static serves the files untouched, to try a filled-in config.js against a real project.
// Options: --port 5173, --host 127.0.0.1 (use 0.0.0.0 to let phones on the same wifi in).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { makeBackend, ApiError } from './backend.mjs';

const FILES = { '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'], '/net.js': ['net.js', 'text/javascript'], '/config.js': ['config.js', 'text/javascript'] };
const root = new URL('../', import.meta.url);

const readBody = (req, max) => new Promise((ok, no) => {
  const parts = []; let size = 0;
  req.on('data', d => { size += d.length; if (size > max) { no(new ApiError(413, { message: 'too large' })); req.resume(); } else parts.push(d); });
  req.on('end', () => ok(Buffer.concat(parts))); req.on('error', no);
});

export async function startServer({ port = 0, host = '127.0.0.1', plain = false, config = null } = {}) {
  const backend = plain ? null : await makeBackend();
  // Knobs for the tests: return false from relay to lose a message, or make rpc calls misbehave
  const knobs = { relay: null, delay: 0, rpc: null, photo: null };
  const rooms = new Map();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'), path = url.pathname;
    const send = (status, body, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      if (path === '/config.js' && !plain) return send(200, 'window.PUZZLE_CONFIG = {}; window.PUZZLE_DEV_BACKEND = true;', 'text/javascript');
      if (path === '/config.js' && config) return send(200, `window.PUZZLE_CONFIG = ${JSON.stringify(config)};`, 'text/javascript');
      if (FILES[path]) return send(200, await readFile(new URL(FILES[path][0], root)), FILES[path][1] + '; charset=utf-8');
      if (path === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (plain) return send(404, { message: 'not found' });
      let m;
      if ((m = path.match(/^\/dev\/rpc\/([a-z_]+)$/)) && req.method === 'POST') {
        const args = JSON.parse((await readBody(req, 1e6)).toString() || '{}');
        const run = () => backend.rpc(m[1], args);
        return send(200, await (knobs.rpc ? knobs.rpc(m[1], args, run) : run()));
      }
      if ((m = path.match(/^\/dev\/photo\/([\w.-]+)$/))) {
        if (knobs.photo) await knobs.photo(req.method, m[1]);
        if (req.method === 'POST') { await backend.upload(m[1], await readBody(req, 5e6), req.headers['content-type']); return send(200, {}); }
        if (req.method === 'DELETE') return send(200, await backend.remove(m[1]));
        const f = backend.files.get(m[1]);
        return f ? send(200, f.body, f.type) : send(404, { message: 'not found' });
      }
      send(404, { message: 'not found' });
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(e);
      if (!res.headersSent) send(e.status || 500, e.body || { message: String(e.message) });
    }
  });

  if (!plain) {
    const wss = new WebSocketServer({ server, path: '/dev/live', maxPayload: 256 * 1024 });
    const presence = room => {
      const list = [...room].filter(c => c.meta).map(c => c.meta);
      for (const c of room) c.send(JSON.stringify({ t: 'presence', list }));
    };
    wss.on('connection', (ws, req) => {
      const topic = new URL(req.url, 'http://x').searchParams.get('topic') || '';
      if (!rooms.has(topic)) rooms.set(topic, new Set());
      const room = rooms.get(topic); room.add(ws);
      ws.on('message', raw => {
        let m; try { m = JSON.parse(raw); } catch { return; }
        if (m.t === 'track') { ws.meta = m.meta; presence(room); }
        else if (m.t === 'send') {
          if (knobs.relay && knobs.relay(m.event, m.payload) === false) return;
          const pass = () => { for (const c of room) if (c !== ws) c.send(JSON.stringify({ t: 'message', event: m.event, payload: m.payload })); };
          if (knobs.delay) setTimeout(pass, knobs.delay); else pass();
        }
      });
      ws.on('close', () => { room.delete(ws); if (room.size) presence(room); else rooms.delete(topic); });
      ws.on('error', () => {});
    });
    server.on('close', () => wss.close());
  }

  await new Promise((ok, no) => { server.once('error', no); server.listen(port, host, ok); });
  const at = server.address().port;
  return {
    url: `http://${host === '0.0.0.0' ? 'localhost' : host}:${at}/`, port: at, backend, knobs, rooms,
    cut: () => { for (const r of rooms.values()) for (const c of r) c.terminate(); },
    close: async () => { for (const r of rooms.values()) for (const c of r) c.terminate(); server.closeAllConnections(); await new Promise(ok => server.close(ok)); if (backend) await backend.close(); }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opt = (name, def) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : def; };
  const plain = process.argv.includes('--static');
  const s = await startServer({ port: Number(opt('port', 5173)), host: opt('host', '127.0.0.1'), plain });
  console.log(`Buka ${s.url}`);
  console.log(plain ? 'File disajiin apa adanya, pakai config.js.' : 'Backend lokal: isi room ilang begitu server ini dimatiin.');
}
