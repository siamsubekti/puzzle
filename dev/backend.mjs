// DEV ONLY. A Supabase stand-in for local play and tests: the real schema.sql in PGlite, photos in
// memory. Every call runs as the role "anon" inside a transaction, the way Supabase does it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const here = name => fileURLToPath(new URL(name, import.meta.url));
export const SCHEMA = readFileSync(here('../supabase/schema.sql'), 'utf8');
export const STUBS = readFileSync(here('./supabase-stubs.sql'), 'utf8');
export const BUCKET = 'puzzle-photos';

export class ApiError extends Error {
  constructor(status, body) { super(body.message); this.status = status; this.body = body; }
}

export async function makeBackend() {
  const db = await PGlite.create();
  await db.exec(STUBS);
  await db.exec(SCHEMA);
  const files = new Map();

  const asAnon = (run, operation = '') => db.transaction(async tx => {
    await tx.query(`select set_config('role', 'anon', true), set_config('storage.operation', $1, true)`, [operation]);
    return run(tx);
  });

  async function rpc(name, args = {}) {
    if (!/^[a-z_]{1,40}$/.test(name)) throw new ApiError(404, { code: 'PGRST202', message: 'unknown function' });
    const { rows } = await db.query(`select p.proargnames as names, (select array_agg(format_type(t, null) order by o) from unnest(p.proargtypes) with ordinality u(t, o)) as types
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1`, [name]);
    const keys = Object.keys(args), fn = rows[0];
    if (!fn || keys.some(k => !(fn.names || []).includes(k))) throw new ApiError(404, { code: 'PGRST202', message: `Could not find the function public.${name}` });
    const list = keys.map((k, i) => `"${k}" => $${i + 1}::${fn.types[fn.names.indexOf(k)]}`).join(', ');
    const values = keys.map(k => fn.types[fn.names.indexOf(k)] === 'jsonb' && args[k] !== null ? JSON.stringify(args[k]) : args[k]);
    try { return (await asAnon(tx => tx.query(`select public.${name}(${list}) as out`, values))).rows[0].out; }
    catch (e) { throw new ApiError(e.code === '42501' ? 401 : 400, { code: e.code || 'XX000', message: e.message }); }
  }

  async function upload(path, body, type) {
    const { file_size_limit: max, allowed_mime_types: types } = (await db.query('select * from storage.buckets where id = $1', [BUCKET])).rows[0];
    if (body.length > Number(max)) throw new ApiError(413, { message: 'The object exceeded the maximum allowed size' });
    if (!types.includes(type)) throw new ApiError(415, { message: `mime type ${type} is not supported` });
    try { await asAnon(tx => tx.query('insert into storage.objects (bucket_id, name) values ($1, $2)', [BUCKET, path]), 'storage.object.upload'); }
    catch (e) { throw new ApiError(e.code === '23505' ? 409 : 403, { message: e.message }); }
    files.set(path, { body, type });
  }
  async function remove(path) {
    const { rows } = await asAnon(tx => tx.query('delete from storage.objects where bucket_id = $1 and name = any($2) returning name', [BUCKET, [path]]), 'storage.object.delete_many');
    for (const r of rows) files.delete(r.name);
    return rows;
  }
  return { db, files, asAnon, rpc, upload, remove, close: () => db.close() };
}
