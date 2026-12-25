-- Puzzle foto sendiri: main bareng lewat Supabase.
-- Paste the whole file into the Supabase SQL editor and press Run. Safe to run again.
--
-- Tables live in the schema "puzzle", which the Data API does not expose. The browser can only
-- call the public functions below; those run as the owner and check everything themselves.

create schema if not exists puzzle;
revoke all on schema puzzle from public;

create table if not exists puzzle.rooms (
  code        text primary key check (code ~ '^[0-9a-hjkmnp-tv-z]{12}$'),
  photo       text not null unique,
  puzzle      jsonb not null,
  state       jsonb not null,
  version     integer not null default 1,   -- goes up with every change of state
  game        integer not null default 1,   -- goes up with every new puzzle in the room
  started_at  timestamptz,
  finished_at timestamptz,
  created_at  timestamptz not null default now(),
  active_at   timestamptz not null default now()
);

create table if not exists puzzle.seats (
  room        text not null references puzzle.rooms (code) on delete cascade,
  seat        smallint not null check (seat in (1, 2)),
  player      text not null,                -- public id, other people see this one
  secret_hash bytea not null,               -- the secret itself is never stored or returned
  name        text not null,
  last_op     text,                         -- last applied move, so a repeated request is harmless
  last_seen   timestamptz not null default now(),
  primary key (room, seat),
  unique (room, secret_hash)
);

-- Every path the database has handed out for an upload
create table if not exists puzzle.photos (
  path       text primary key,
  used       boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists rooms_active on puzzle.rooms (active_at);

-- No policies on purpose: nobody but the owner gets through, even if a grant slips in later
alter table puzzle.rooms  enable row level security;
alter table puzzle.seats  enable row level security;
alter table puzzle.photos enable row level security;
revoke all on all tables in schema puzzle from public, anon, authenticated;

------------------------------------------------------------------------------------------------
-- Helpers
------------------------------------------------------------------------------------------------

-- 14 random bytes of a uuid, 5 bits each; the two bytes that carry the uuid version are skipped
create or replace function puzzle.new_code() returns text
language sql volatile set search_path = '' as $$
  select string_agg(substr('0123456789abcdefghjkmnpqrstvwxyz', (get_byte(b, i) & 31) + 1, 1), '')
  from (select uuid_send(gen_random_uuid()) as b) u, unnest(array[0,1,2,3,4,5,7,9,10,11,12,13]) i
$$;

create or replace function puzzle.hash(p_secret text) returns bytea
language plpgsql immutable set search_path = '' as $$
begin
  if p_secret is null or p_secret !~ '^[0-9a-f]{32,64}$' then raise exception 'bad_input: secret' using errcode = '22023'; end if;
  return sha256(convert_to(p_secret, 'UTF8'));
end $$;

create or replace function puzzle.clean_name(p_name text, p_seat int) returns text
language plpgsql immutable set search_path = '' as $$
declare v text;
begin
  if char_length(coalesce(p_name, '')) > 20 then raise exception 'bad_input: name' using errcode = '22023'; end if;
  -- control characters and the ones that flip or hide text
  v := regexp_replace(coalesce(p_name, ''), '[\u0001-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]', '', 'g');
  return coalesce(nullif(btrim(v), ''), 'Pemain ' || p_seat);
end $$;

create or replace function puzzle.num(p jsonb, p_min numeric, p_max numeric, p_whole boolean, p_what text) returns numeric
language plpgsql immutable set search_path = '' as $$
declare v numeric;
begin
  if p is null or jsonb_typeof(p) <> 'number' then raise exception 'bad_input: %', p_what using errcode = '22023'; end if;
  v := (p #>> '{}')::numeric;
  if v < p_min or v > p_max or (p_whole and v <> trunc(v)) then raise exception 'bad_input: %', p_what using errcode = '22023'; end if;
  return v;
end $$;

-- Checks the puzzle and rebuilds it with only the known fields
create or replace function puzzle.clean_puzzle(p jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  v_seed bigint; v_want int; v_cols int; v_rows int; v_bh numeric;
begin
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'bad_input: puzzle' using errcode = '22023'; end if;
  v_seed := puzzle.num(p -> 'seed', 0, 4294967295, true, 'seed');
  v_want := puzzle.num(p -> 'want', 12, 150, true, 'want');
  v_cols := puzzle.num(p -> 'cols', 2, 32, true, 'cols');
  v_rows := puzzle.num(p -> 'rows', 2, 32, true, 'rows');
  v_bh   := round(puzzle.num(p -> 'bh', 480, 2050, false, 'bh'), 2);   -- height of a photo that is 1000 wide
  if v_want not in (12, 24, 48, 96, 150) then raise exception 'bad_input: want' using errcode = '22023'; end if;
  if v_cols * v_rows > 200 then raise exception 'bad_input: grid' using errcode = '22023'; end if;
  if coalesce(p ->> 'shape', '') not in ('wide', 'tall') then raise exception 'bad_input: shape' using errcode = '22023'; end if;
  return jsonb_build_object('seed', v_seed, 'want', v_want, 'cols', v_cols, 'rows', v_rows, 'bh', v_bh, 'shape', p ->> 'shape');
end $$;

-- Checks that every piece is there exactly once and rebuilds the state with only the known fields
create or replace function puzzle.clean_state(p jsonb, p_total int) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  seen boolean[] := array_fill(false, array[p_total]);
  v_locked int[] := '{}'; v_ids int[]; v_loose jsonb := '[]'; g jsonb; e jsonb; i int; n int := 0;
begin
  if p is null or jsonb_typeof(p) <> 'object' or octet_length(p::text) > 65536
     or jsonb_typeof(p -> 'locked') is distinct from 'array' or jsonb_typeof(p -> 'loose') is distinct from 'array'
     or jsonb_array_length(p -> 'locked') > p_total or jsonb_array_length(p -> 'loose') > p_total
  then raise exception 'bad_input: state' using errcode = '22023'; end if;
  for e in select value from jsonb_array_elements(p -> 'locked') loop
    i := puzzle.num(e, 0, p_total - 1, true, 'state');
    if seen[i + 1] then raise exception 'bad_input: state' using errcode = '22023'; end if;
    seen[i + 1] := true; v_locked := v_locked || i; n := n + 1;
  end loop;
  for g in select value from jsonb_array_elements(p -> 'loose') loop
    if jsonb_typeof(g) <> 'object' or jsonb_typeof(g -> 'p') is distinct from 'array' or jsonb_array_length(g -> 'p') not between 1 and p_total
    then raise exception 'bad_input: state' using errcode = '22023'; end if;
    v_ids := '{}';
    for e in select value from jsonb_array_elements(g -> 'p') loop
      i := puzzle.num(e, 0, p_total - 1, true, 'state');
      if seen[i + 1] then raise exception 'bad_input: state' using errcode = '22023'; end if;
      seen[i + 1] := true; v_ids := v_ids || i; n := n + 1;
    end loop;
    v_loose := v_loose || jsonb_build_array(jsonb_build_object('p', to_jsonb(v_ids),
      'x', round(puzzle.num(g -> 'x', -20000, 20000, false, 'state'), 2), 'y', round(puzzle.num(g -> 'y', -20000, 20000, false, 'state'), 2)));
  end loop;
  if n <> p_total then raise exception 'bad_input: state' using errcode = '22023'; end if;
  return jsonb_build_object('locked', to_jsonb(v_locked), 'loose', v_loose);
end $$;

create or replace function puzzle.clock(r puzzle.rooms) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('on', r.started_at is not null and r.finished_at is null,
    'ms', case when r.started_at is null then 0 else greatest(0, round(extract(epoch from coalesce(r.finished_at, clock_timestamp()) - r.started_at) * 1000)) end)
$$;

create or replace function puzzle.room_json(r puzzle.rooms) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('code', r.code, 'version', r.version, 'game', r.game, 'photo', r.photo, 'puzzle', r.puzzle, 'state', r.state)
$$;

create or replace function puzzle.people(p_code text) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('seat', s.seat, 'id', s.player, 'name', s.name, 'live', s.last_seen > clock_timestamp() - interval '30 seconds') order by s.seat), '[]')
  from puzzle.seats s where s.room = p_code
$$;

create or replace function puzzle.me(p_code text, p_hash bytea) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce((select jsonb_build_object('role', 'player', 'seat', s.seat, 'id', s.player) from puzzle.seats s where s.room = p_code and s.secret_hash = p_hash),
    jsonb_build_object('role', 'spectator'))
$$;

create or replace function puzzle.reply(r puzzle.rooms, p_hash bytea, p_ok boolean, p_reason text default null) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('ok', p_ok, 'reason', p_reason, 'me', puzzle.me(r.code, p_hash), 'people', puzzle.people(r.code), 'clock', puzzle.clock(r), 'room', puzzle.room_json(r))
$$;

-- Marks a reserved path as taken by a room; fails for any path the database did not hand out just now
create or replace function puzzle.claim_photo(p_path text) returns void
language plpgsql volatile set search_path = '' as $$
begin
  update puzzle.photos set used = true where path = p_path and not used and created_at > now() - interval '15 minutes';
  if not found then raise exception 'bad_input: photo' using errcode = '22023'; end if;
end $$;

-- Used by the storage policies below
create or replace function puzzle.photo_open(p_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from puzzle.photos where path = p_path and not used and created_at > now() - interval '15 minutes')
$$;
create or replace function puzzle.photo_orphan(p_path text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (select 1 from puzzle.rooms where photo = p_path)
$$;

------------------------------------------------------------------------------------------------
-- What the browser may call
------------------------------------------------------------------------------------------------

create or replace function public.reserve_photo() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_path text;
begin
  delete from puzzle.photos p where p.created_at < now() - interval '1 day' and not exists (select 1 from puzzle.rooms r where r.photo = p.path);
  if (select count(*) from puzzle.photos where created_at > now() - interval '1 day') >= 200 then raise exception 'photo_limit' using errcode = 'P0001'; end if;
  insert into puzzle.photos (path) values (replace(gen_random_uuid()::text, '-', '') || '.jpg') returning path into v_path;
  return jsonb_build_object('ok', true, 'path', v_path);
end $$;

create or replace function public.create_room(p_secret text, p_name text, p_photo text, p_puzzle jsonb, p_state jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_hash bytea := puzzle.hash(p_secret); v_puzzle jsonb := puzzle.clean_puzzle(p_puzzle); v_state jsonb; r puzzle.rooms;
begin
  v_state := puzzle.clean_state(p_state, (v_puzzle ->> 'cols')::int * (v_puzzle ->> 'rows')::int);
  perform pg_advisory_xact_lock(hashtext('puzzle.create_room'));  -- one at a time, so the cap holds
  delete from puzzle.rooms where active_at < now() - interval '7 days';
  if (select count(*) from puzzle.rooms) >= 200 then raise exception 'room_limit' using errcode = 'P0001'; end if;
  perform puzzle.claim_photo(p_photo);
  insert into puzzle.rooms (code, photo, puzzle, state) values (puzzle.new_code(), p_photo, v_puzzle, v_state) returning * into r;
  insert into puzzle.seats (room, seat, player, secret_hash, name)
    values (r.code, 1, left(replace(gen_random_uuid()::text, '-', ''), 12), v_hash, puzzle.clean_name(p_name, 1));
  return puzzle.reply(r, v_hash, true);
end $$;

create or replace function public.get_room(p_code text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare r puzzle.rooms;
begin
  select * into r from puzzle.rooms where code = p_code and active_at > now() - interval '7 days';
  if not found then return jsonb_build_object('ok', false, 'reason', 'gone'); end if;
  return jsonb_build_object('ok', true, 'people', puzzle.people(r.code), 'clock', puzzle.clock(r), 'room', puzzle.room_json(r));
end $$;

-- p_seat = false only takes back a seat that is already ours, and never sits a spectator down
create or replace function public.join_room(p_code text, p_secret text, p_name text, p_seat boolean default true) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_hash bytea := puzzle.hash(p_secret); r puzzle.rooms; v_seat int;
begin
  perform puzzle.clean_name(p_name, 1);
  select * into r from puzzle.rooms where code = p_code and active_at > now() - interval '7 days' for update;  -- joins queue up here
  if not found then return jsonb_build_object('ok', false, 'reason', 'gone'); end if;
  update puzzle.rooms set active_at = clock_timestamp() where code = r.code;
  update puzzle.seats set last_seen = clock_timestamp(), name = puzzle.clean_name(p_name, seat) where room = r.code and secret_hash = v_hash;
  if not found and p_seat then
    select n into v_seat from unnest(array[1, 2]) n where not exists (select 1 from puzzle.seats where room = r.code and seat = n) order by n limit 1;
    if v_seat is null then  -- nobody left, but somebody may have gone quiet
      delete from puzzle.seats where room = r.code and last_seen < clock_timestamp() - interval '30 seconds' and seat = (
        select seat from puzzle.seats where room = r.code and last_seen < clock_timestamp() - interval '30 seconds' order by last_seen limit 1)
      returning seat into v_seat;
    end if;
    if v_seat is not null then
      insert into puzzle.seats (room, seat, player, secret_hash, name, last_seen)
        values (r.code, v_seat, left(replace(gen_random_uuid()::text, '-', ''), 12), v_hash, puzzle.clean_name(p_name, v_seat), clock_timestamp());
    end if;
  end if;
  return puzzle.reply(r, v_hash, true);
end $$;

create or replace function public.heartbeat(p_code text, p_secret text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_hash bytea := puzzle.hash(p_secret); r puzzle.rooms;
begin
  select * into r from puzzle.rooms where code = p_code and active_at > now() - interval '7 days';
  if not found then return jsonb_build_object('ok', false, 'reason', 'gone'); end if;
  -- room before seat, the same order as everywhere else, so two calls cannot block each other
  if r.active_at < now() - interval '1 hour' and exists (select 1 from puzzle.seats where room = r.code and secret_hash = v_hash) then
    update puzzle.rooms set active_at = now() where code = r.code;
  end if;
  update puzzle.seats set last_seen = clock_timestamp() where room = r.code and secret_hash = v_hash;
  return jsonb_build_object('ok', true, 'me', puzzle.me(r.code, v_hash), 'people', puzzle.people(r.code), 'clock', puzzle.clock(r), 'version', r.version, 'game', r.game);
end $$;

-- p_soft is for a closing or reloading page: the seat stays reclaimable for 10 more seconds
create or replace function public.leave_room(p_code text, p_secret text, p_soft boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_hash bytea := puzzle.hash(p_secret);
begin
  if p_soft then
    update puzzle.seats set last_seen = least(last_seen, clock_timestamp() - interval '20 seconds') where room = p_code and secret_hash = v_hash;
  else
    delete from puzzle.seats where room = p_code and secret_hash = v_hash;
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Compare and swap: only a seated player, only on top of the version they last saw
create or replace function public.commit_state(p_code text, p_secret text, p_version integer, p_op text, p_state jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_hash bytea := puzzle.hash(p_secret); r puzzle.rooms; s puzzle.seats; v_total int; v_state jsonb;
begin
  if p_version is null or p_op is null or p_op !~ '^[0-9a-z-]{1,40}$' then raise exception 'bad_input: op' using errcode = '22023'; end if;
  select * into r from puzzle.rooms where code = p_code and active_at > now() - interval '7 days' for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'gone'); end if;
  update puzzle.seats set last_seen = clock_timestamp() where room = r.code and secret_hash = v_hash returning * into s;
  if not found then return puzzle.reply(r, v_hash, false, 'not_player'); end if;
  if s.last_op = p_op then return puzzle.reply(r, v_hash, true, 'repeat'); end if;  -- the first reply got lost
  if r.version <> p_version or r.finished_at is not null then return puzzle.reply(r, v_hash, false, 'stale'); end if;
  v_total := (r.puzzle ->> 'cols')::int * (r.puzzle ->> 'rows')::int;
  v_state := puzzle.clean_state(p_state, v_total);
  update puzzle.rooms set state = v_state, version = version + 1, active_at = clock_timestamp(), started_at = coalesce(started_at, clock_timestamp()),
    finished_at = case when jsonb_array_length(v_state -> 'locked') = v_total then clock_timestamp() end
    where code = r.code returning * into r;
  update puzzle.seats set last_op = p_op where room = r.code and seat = s.seat;
  return jsonb_build_object('ok', true, 'version', r.version, 'game', r.game, 'clock', puzzle.clock(r));
end $$;

-- Reshuffle, other piece count, or (with p_photo) another picture
create or replace function public.new_game(p_code text, p_secret text, p_game integer, p_puzzle jsonb, p_state jsonb, p_photo text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_hash bytea := puzzle.hash(p_secret); r puzzle.rooms; v_puzzle jsonb := puzzle.clean_puzzle(p_puzzle); v_state jsonb;
begin
  v_state := puzzle.clean_state(p_state, (v_puzzle ->> 'cols')::int * (v_puzzle ->> 'rows')::int);
  select * into r from puzzle.rooms where code = p_code and active_at > now() - interval '7 days' for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'gone'); end if;
  update puzzle.seats set last_seen = clock_timestamp() where room = r.code and secret_hash = v_hash;
  if not found then return puzzle.reply(r, v_hash, false, 'not_player'); end if;
  if r.game is distinct from p_game then return puzzle.reply(r, v_hash, false, 'stale'); end if;  -- the other player was first
  if p_photo is not null then perform puzzle.claim_photo(p_photo); end if;
  update puzzle.rooms set puzzle = v_puzzle, state = v_state, photo = coalesce(p_photo, photo), version = version + 1, game = game + 1,
    started_at = null, finished_at = null, active_at = clock_timestamp()
    where code = r.code returning * into r;
  return puzzle.reply(r, v_hash, true);
end $$;

------------------------------------------------------------------------------------------------
-- Grants. Supabase gives anon and authenticated EXECUTE on new functions in "public" by default,
-- so everything is taken away first and only what the site needs is given back.
------------------------------------------------------------------------------------------------
revoke execute on all functions in schema puzzle from public, anon, authenticated;
grant usage on schema puzzle to anon;                             -- only to reach the two policy helpers
grant execute on function puzzle.photo_open(text), puzzle.photo_orphan(text) to anon;

revoke execute on function public.reserve_photo() from public, anon, authenticated;
revoke execute on function public.create_room(text, text, text, jsonb, jsonb) from public, anon, authenticated;
revoke execute on function public.get_room(text) from public, anon, authenticated;
revoke execute on function public.join_room(text, text, text, boolean) from public, anon, authenticated;
revoke execute on function public.heartbeat(text, text) from public, anon, authenticated;
revoke execute on function public.leave_room(text, text, boolean) from public, anon, authenticated;
revoke execute on function public.commit_state(text, text, integer, text, jsonb) from public, anon, authenticated;
revoke execute on function public.new_game(text, text, integer, jsonb, jsonb, text) from public, anon, authenticated;

grant execute on function public.reserve_photo() to anon;
grant execute on function public.create_room(text, text, text, jsonb, jsonb) to anon;
grant execute on function public.get_room(text) to anon;
grant execute on function public.join_room(text, text, text, boolean) to anon;
grant execute on function public.heartbeat(text, text) to anon;
grant execute on function public.leave_room(text, text, boolean) to anon;
grant execute on function public.commit_state(text, text, integer, text, jsonb) to anon;
grant execute on function public.new_game(text, text, integer, jsonb, jsonb, text) to anon;

------------------------------------------------------------------------------------------------
-- Photos: public to read by exact address, JPEG only, 2 MB at most
------------------------------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('puzzle-photos', 'puzzle-photos', true, 2097152, array['image/jpeg'])
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- Upload: only to a path reserve_photo() has just given out. No update policy, so no overwriting.
drop policy if exists "puzzle foto: upload" on storage.objects;
create policy "puzzle foto: upload" on storage.objects for insert to anon
  with check (bucket_id = 'puzzle-photos' and puzzle.photo_open(name));

-- Remove: only a photo no room uses any more
drop policy if exists "puzzle foto: hapus" on storage.objects;
create policy "puzzle foto: hapus" on storage.objects for delete to anon
  using (bucket_id = 'puzzle-photos' and puzzle.photo_orphan(name));

-- Removing also needs to "see" the row. This opens it for the remove call only, so listing stays shut.
drop policy if exists "puzzle foto: cari buat dihapus" on storage.objects;
create policy "puzzle foto: cari buat dihapus" on storage.objects for select to anon
  using (bucket_id = 'puzzle-photos' and storage.allow_only_operation('storage.object.delete_many') and puzzle.photo_orphan(name));

notify pgrst, 'reload schema';
