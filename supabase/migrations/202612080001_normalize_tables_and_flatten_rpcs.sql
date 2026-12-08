-- Normalize journal events, hash operation receipts, add missing indexes,
-- and flatten table_read / table_command RPCs into single-pass functions.
begin;

-- 1. Missing indexes for membership lookups, owner lookups, and scene template asset scans.
create index if not exists table_members_user_id_idx
  on table_backend.members (user_id);

create index if not exists tables_owner_id_idx
  on table_backend.tables (owner_id);

create index if not exists table_templates_scene_table_id_idx
  on table_backend.templates ((document #>> '{scene,layout,tableId}'))
  where document #>> '{scene,layout,tableId}' is not null;

-- 2. Fix table_backend.operations unbounded payload bloat with SHA-256 input hashes and pruning.
create or replace function table_backend.operation_hash(v jsonb) returns text
language sql immutable set search_path = pg_catalog as $$
 select encode(sha256(convert_to(v::text, 'UTF8')), 'hex')
$$;

alter table table_backend.operations
  add column if not exists input_hash text,
  add column if not exists created_at timestamptz not null default clock_timestamp();

update table_backend.operations
  set input_hash = table_backend.operation_hash(input)
  where input_hash is null and input is not null;

alter table table_backend.operations
  alter column input drop not null,
  alter column input_hash set not null;

create index if not exists table_operations_created_at_idx
  on table_backend.operations (created_at);

create or replace function table_backend.prune_old_operations(p_keep interval default interval '7 days')
returns bigint language plpgsql set search_path = pg_catalog as $$
declare deleted_count bigint;
begin
  delete from table_backend.operations
  where created_at < clock_timestamp() - p_keep;
  get diagnostics deleted_count = row_count;
  return deleted_count;
end $$;

-- 3. Normalize unbounded events JSONB array into table_backend.table_events.
create table if not exists table_backend.table_events (
  table_id text not null references table_backend.tables(id) on delete cascade,
  id text not null,
  seq bigserial not null,
  payload jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (table_id, id)
);

create index if not exists table_events_table_id_seq_idx
  on table_backend.table_events (table_id, seq);

alter table table_backend.table_events enable row level security;
revoke all on table_backend.table_events from public, anon, authenticated;

insert into table_backend.table_events (table_id, id, payload, created_at)
select
  t.id,
  coalesce(nullif(e.value->>'id', ''), gen_random_uuid()::text),
  e.value,
  coalesce(nullif(e.value->>'at', '')::timestamptz, t.updated_at, clock_timestamp())
from table_backend.tables t
cross join lateral jsonb_array_elements(t.events) with ordinality as e(value, ord)
order by t.id, e.ord
on conflict (table_id, id) do nothing;

update table_backend.tables
  set events = '[]'::jsonb
  where events <> '[]'::jsonb;

-- Lightweight delta RPC for incremental journal polling.
create or replace function public.table_events_since(
  p_table_id text,
  p_after_seq bigint default 0,
  p_limit integer default 100
) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog as $$
declare
  actor uuid := table_backend.actor();
  t table_backend.tables;
  director boolean;
  rows_json jsonb;
  last_seq bigint;
  has_more boolean;
begin
  perform table_backend.require(
    table_backend.ident(to_jsonb(p_table_id))
    and p_after_seq is not null and p_after_seq >= 0
    and p_limit is not null and p_limit between 1 and 500
  );
  select * into t from table_backend.tables where id = p_table_id;
  if t.id is null or not table_backend.is_member(t.id) then
    raise exception using errcode = 'PT404', message = 'Стол не найден';
  end if;
  director := t.owner_id = actor;

  with fetched as (
    select e.seq, e.payload
    from table_backend.table_events e
    where e.table_id = t.id
      and e.seq > p_after_seq
      and (director or e.payload->'public' = 'true' or e.payload->>'actor' = actor::text)
    order by e.seq asc
    limit p_limit + 1
  ),
  page as (
    select seq, payload from fetched order by seq asc limit p_limit
  )
  select
    coalesce(jsonb_agg(payload || jsonb_build_object('seq', seq) order by seq asc), '[]'::jsonb),
    coalesce(max(seq), p_after_seq),
    (select count(*) > p_limit from fetched)
  into rows_json, last_seq, has_more
  from page;

  return jsonb_build_object(
    'events', rows_json,
    'lastSeq', last_seq,
    'hasMore', has_more
  );
end $$;

-- 4. Flattened public.table_read(text): single row fetch + normalized events.
create or replace function public.table_read(p_table_id text) returns jsonb
language plpgsql stable security definer set search_path = pg_catalog as $$
declare
  actor uuid := table_backend.actor();
  t table_backend.tables;
  director boolean;
  result jsonb;
  members jsonb;
  scenes jsonb;
  materials jsonb;
  events jsonb;
  offers jsonb;
  trades jsonb;
  mine jsonb;
  visibility jsonb;
begin
  select * into t from table_backend.tables where id = p_table_id;
  if t.id is null or not table_backend.is_member(t.id) then
    raise exception using errcode = 'PT404', message = 'Стол не найден';
  end if;
  director := t.owner_id = actor;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'userId', m.user_id,
      'name', m.name,
      'role', case when m.user_id = t.owner_id then 'director' else 'player' end,
      'hero', table_backend.hero(case when t.archived then h.snapshot else c.document end, h.visibility)
    ) order by m.user_id
  ), '[]'::jsonb)
  into members
  from table_backend.members m
  left join table_backend.heroes h
    on h.table_id = m.table_id and h.user_id = m.user_id and h.hero_id = m.active_hero_id
  left join public.characters c
    on c.user_id = h.user_id and c.id = h.hero_id
  where m.table_id = t.id;

  select
    coalesce(jsonb_agg(hero_id order by hero_id), '[]'::jsonb),
    coalesce(jsonb_object_agg(hero_id, h.visibility), '{}'::jsonb)
  into mine, visibility
  from table_backend.heroes h
  where table_id = t.id and user_id = actor;

  select coalesce(jsonb_agg(
    case when director then s else table_backend.public_scene(s) end order by pos
  ), '[]'::jsonb)
  into scenes
  from jsonb_array_elements(t.scenes) with ordinality as e(s, pos)
  where director or (s->'published' = 'true' and s->>'status' <> 'prepared');

  select coalesce(jsonb_agg(s order by pos), '[]'::jsonb)
  into materials
  from jsonb_array_elements(t.materials) with ordinality as e(s, pos)
  where director or s->'public' = 'true';

  select coalesce(jsonb_agg(e.payload order by e.seq asc), '[]'::jsonb)
  into events
  from table_backend.table_events e
  where e.table_id = t.id
    and (director or e.payload->'public' = 'true' or e.payload->>'actor' = actor::text);

  select coalesce(jsonb_agg(s order by pos), '[]'::jsonb)
  into offers
  from jsonb_array_elements(t.offers) with ordinality as e(s, pos)
  where director or s->>'fromUserId' = actor::text or s->>'toUserId' = actor::text;

  select coalesce(jsonb_agg(s order by pos), '[]'::jsonb)
  into trades
  from jsonb_array_elements(t.trades) with ordinality as e(s, pos)
  where s->>'fromUserId' = actor::text or s->>'toUserId' = actor::text;

  result := table_backend.summary(t) || jsonb_build_object(
    'actorId', actor,
    'members', members,
    'myHeroIds', mine,
    'visibility', visibility,
    'scenes', scenes,
    'materials', materials,
    'events', events,
    'offers', offers,
    'trades', trades,
    'board', table_backend.project_board(t, director),
    'companions', t.companions
  ) || table_backend.project_combat(t, director);

  if director then
    result := result || jsonb_build_object('inviteCode', t.invite_code);
  end if;
  if t.transfer_to is not null and (director or t.transfer_to = actor) then
    result := result || jsonb_build_object('transferTo', t.transfer_to);
  end if;

  return result;
end $$;

-- 5. Flattened public.table_command(text, jsonb): single FOR UPDATE lock, single UPDATE,
--    SHA-256 operation deduplication, normalized events, CAS monotonicity, and one table_read().
create or replace function public.table_command(p_table_id text, p_command jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  actor uuid := table_backend.actor();
  op text := p_command->>'operationId';
  kind text := p_command->>'type';
  p jsonb := p_command->'payload';
  op_hash text;
  cached table_backend.operations;
  t table_backend.tables;
  target uuid;
  director boolean;
  new_rev bigint;
  -- Core / items / trades variables
  v jsonb;
  offer jsonb;
  trade jsonb;
  doc jsonb;
  other_doc jsonb;
  prev_updated_at timestamptz;
  other_updated_at timestamptz;
  next_updated_at timestamptz;
  moved jsonb;
  first_move jsonb;
  affected integer;
  -- Board / workspace / drawing variables
  b jsonb;
  item_target jsonb;
  pin jsonb;
  scene_pos integer;
  counter_pos integer;
  path text[];
  counter_value numeric;
  placement jsonb;
  settings jsonb;
  selected_material jsonb;
  material_pos integer;
  selected jsonb;
  next_board jsonb;
  strokes jsonb;
  new_stroke jsonb;
  -- Combat variables
  s jsonb;
  battle jsonb;
  available jsonb;
  active_turn jsonb;
  side text;
  initiative text;
  -- Journal / companions variables
  event_id text;
  event_at timestamptz;
  entry jsonb;
  companion jsonb;
  companion_id jsonb;
begin
  perform table_backend.require(
    jsonb_typeof(p_command) = 'object'
    and table_backend.ident(p_command->'operationId')
    and table_backend.str(p_command->'type', 80)
    and jsonb_typeof(p) = 'object'
    and octet_length(p_command::text) <= 2097152
  );

  op_hash := table_backend.operation_hash(jsonb_build_object('tableId', p_table_id, 'command', p_command));

  -- Serialize retries before looking at revisions.
  perform pg_advisory_xact_lock(hashtextextended(actor::text || ':' || op, 0));
  select * into cached from table_backend.operations where user_id = actor and operation_id = op;
  if found then
    if cached.input_hash <> op_hash then
      raise exception using errcode = 'PT409', message = 'Идентификатор операции уже использован';
    end if;
    -- Reproject CURRENT authorized state; a replay never returns a cached private snapshot.
    if cached.result_table_id is null or not exists(select 1 from table_backend.tables where id = cached.result_table_id) then
      return null;
    end if;
    if not table_backend.is_member(cached.result_table_id) then
      raise exception using errcode = 'PT404', message = 'Стол не найден';
    end if;
    return public.table_read(cached.result_table_id);
  end if;

  if kind = 'create' then
    perform table_backend.require(p_table_id is null and table_backend.str(p->'name') and table_backend.str(p->'memberName'));
    insert into table_backend.tables(id, name, owner_id, invite_code)
    values (gen_random_uuid()::text, btrim(p->>'name'), actor, gen_random_uuid()::text)
    returning * into t;
    insert into table_backend.members(table_id, user_id, name)
    values (t.id, actor, btrim(p->>'memberName'));
    insert into public.table_signals values (t.id, t.revision);

  elsif kind = 'join' then
    perform table_backend.require(p_table_id is null and table_backend.str(p->'inviteCode', 80) and table_backend.str(p->'memberName'));
    select * into t from table_backend.tables where invite_code = p->>'inviteCode' for update;
    if t.id is null or actor = any(t.blocked) then
      raise exception using errcode = 'PT404', message = 'Приглашение недоступно';
    end if;
    if t.archived then
      raise exception using errcode = 'PT409', message = 'Стол в архиве';
    end if;
    if not table_backend.is_member(t.id) then
      if (select count(*) from table_backend.members where table_id = t.id) >= 10 then
        raise exception using errcode = 'PT409', message = 'За столом уже десять участников';
      end if;
      insert into table_backend.members(table_id, user_id, name)
      values (t.id, actor, btrim(p->>'memberName'));
      update table_backend.tables
        set revision = revision + 1, updated_at = clock_timestamp()
        where id = t.id
        returning revision into new_rev;
      insert into public.table_signals values (t.id, new_rev)
        on conflict (id) do update set revision = excluded.revision;
    end if;

  else
    perform table_backend.require(table_backend.ident(to_jsonb(p_table_id)) and table_backend.num(p_command->'expectedRevision', 1));
    select * into t from table_backend.tables where id = p_table_id for update;
    if t.id is null or not table_backend.is_member(t.id) then
      raise exception using errcode = 'PT404', message = 'Стол не найден';
    end if;
    if t.revision <> (p_command->>'expectedRevision')::bigint then
      raise exception using errcode = 'PT409', message = 'Конфликт версии стола. Обновите данные';
    end if;
    director := t.owner_id = actor;

    if t.archived and kind <> all(array['archive','leave','visibility','delete','transfer','accept-transfer']) then
      raise exception using errcode = 'PT409', message = 'Стол в архиве';
    end if;

    if kind = any(array[
      'rename','rotate-invite','archive','kick','allow-member','delete','transfer',
      'remove-hero','save-scene','delete-scene','start-scene','save-material','delete-material','offer-item',
      'board-grid','board-background','board-show','board-move','board-remove',
      'board-add-counter','board-pin-counter','board-unpin-counter','board-place-counter',
      'board-step-counter','board-start-scene','board-draw','board-undo-stroke',
      'combat-start','combat-next-round',
      'save-companion','delete-companion'
    ]) and not director then
      raise exception using errcode = '42501', message = 'Действие доступно ведущему';
    end if;

    case kind
      -- Core table commands
      when 'rename' then
        perform table_backend.require(table_backend.str(p->'name'));
        update table_backend.tables
          set name = btrim(p->>'name'), revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'rotate-invite' then
        update table_backend.tables
          set invite_code = gen_random_uuid()::text, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'archive' then
        perform table_backend.require(jsonb_typeof(p->'archived') = 'boolean');
        if not t.archived and p->'archived' = 'true' then
          update table_backend.heroes h
            set snapshot = c.document
            from public.characters c
            where h.table_id = t.id and c.user_id = h.user_id and c.id = h.hero_id;
        end if;
        update table_backend.tables
          set archived = (p->>'archived')::boolean, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'delete' then
        delete from table_backend.tables where id = t.id;

      when 'transfer' then
        target := (p->>'userId')::uuid;
        if target = actor or not exists(select 1 from table_backend.members where table_id = t.id and user_id = target) then
          raise exception using errcode = '22023', message = 'Участник не найден';
        end if;
        update table_backend.tables
          set transfer_to = target, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'accept-transfer' then
        if t.transfer_to is distinct from actor then
          raise exception using errcode = '42501', message = 'Передача роли недоступна';
        end if;
        perform table_backend.cancel_for(t.id, actor);
        delete from table_backend.heroes where table_id = t.id and user_id = actor;
        update table_backend.members set active_hero_id = null where table_id = t.id and user_id = actor;
        update table_backend.tables
          set owner_id = actor, transfer_to = null, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'leave', 'kick' then
        target := case when kind = 'leave' then actor else (p->>'userId')::uuid end;
        if target = t.owner_id then
          raise exception using errcode = 'PT409', message = 'Сначала передайте роль ведущего или удалите стол';
        end if;
        if not exists(select 1 from table_backend.members where table_id = t.id and user_id = target) then
          raise exception using errcode = 'PT404', message = 'Участник не найден';
        end if;
        perform table_backend.cancel_for(t.id, target);
        delete from table_backend.members where table_id = t.id and user_id = target;
        update table_backend.tables
          set transfer_to = case when transfer_to = target then null else transfer_to end,
              blocked = case when kind = 'kick' then array_append(blocked, target) else blocked end,
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'allow-member' then
        perform table_backend.require(jsonb_typeof(p->'userId') = 'string' and p->>'userId' is not null);
        target := (p->>'userId')::uuid;
        update table_backend.tables
          set blocked = array_remove(blocked, target), revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'attach-hero' then
        if director then
          raise exception using errcode = '42501', message = 'Ведущий не добавляет своего героя';
        end if;
        perform table_backend.require(table_backend.ident(p->'heroId'));
        v := table_backend.visibility(p->'visibility');
        -- Same actor hero is unique across all tables; serialize attachment races.
        perform pg_advisory_xact_lock(hashtextextended('hero:' || actor::text || ':' || (p->>'heroId'), 0));
        select document into doc from public.characters where user_id = actor and id = p->>'heroId' for update;
        if not found then
          raise exception using errcode = 'PT404', message = 'Герой не найден';
        end if;
        if exists(select 1 from table_backend.heroes where user_id = actor and hero_id = p->>'heroId') then
          raise exception using errcode = 'PT409', message = 'Герой уже за столом';
        end if;
        insert into table_backend.heroes values (t.id, actor, p->>'heroId', v, null);
        update table_backend.members
          set active_hero_id = coalesce(active_hero_id, p->>'heroId')
          where table_id = t.id and user_id = actor;

      when 'activate-hero' then
        perform table_backend.require(table_backend.ident(p->'heroId'));
        if director or not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = actor and hero_id = p->>'heroId') then
          raise exception using errcode = 'PT404', message = 'Герой не найден';
        end if;
        update table_backend.members set active_hero_id = p->>'heroId' where table_id = t.id and user_id = actor;

      when 'remove-hero' then
        target := (p->>'userId')::uuid;
        perform table_backend.require(table_backend.ident(p->'heroId'));
        if not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = target and hero_id = p->>'heroId') then
          raise exception using errcode = 'PT404', message = 'Герой не найден';
        end if;
        perform table_backend.cancel_for(t.id, target, p->>'heroId');
        delete from table_backend.heroes where table_id = t.id and user_id = target and hero_id = p->>'heroId';
        update table_backend.members set active_hero_id = null where table_id = t.id and user_id = target and active_hero_id = p->>'heroId';

      when 'visibility' then
        perform table_backend.require(table_backend.ident(p->'heroId'));
        v := table_backend.visibility(p->'visibility');
        update table_backend.heroes set visibility = v where table_id = t.id and user_id = actor and hero_id = p->>'heroId';
        if not found then
          raise exception using errcode = 'PT404', message = 'Герой не найден';
        end if;

      when 'save-scene' then
        v := table_backend.scene(p->'scene');
        update table_backend.tables
          set scenes = (select coalesce(jsonb_agg(e.s), '[]'::jsonb) from jsonb_array_elements(t.scenes) e(s) where e.s->>'id' <> v->>'id') || jsonb_build_array(v),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'delete-scene' then
        perform table_backend.require(table_backend.ident(p->'sceneId'));
        update table_backend.tables
          set scenes = (select coalesce(jsonb_agg(e.s), '[]'::jsonb) from jsonb_array_elements(t.scenes) e(s) where e.s->>'id' <> p->>'sceneId'),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'start-scene' then
        perform table_backend.require(table_backend.ident(p->'sceneId'));
        select e.s into v from jsonb_array_elements(t.scenes) e(s) where e.s->>'id' = p->>'sceneId';
        if v is null then
          raise exception using errcode = 'PT404', message = 'Сцена не найдена';
        end if;
        update table_backend.tables
          set scenes = (
            select coalesce(jsonb_agg(
              case when rows.s->>'id' = p->>'sceneId' then jsonb_set(rows.s, '{status}', '"active"'::jsonb) else rows.s end
              order by rows.ord
            ), '[]'::jsonb)
            from jsonb_array_elements(t.scenes) with ordinality as rows(s, ord)
          ),
          revision = revision + 1,
          updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'save-material' then
        v := p->'material';
        perform table_backend.require(
          jsonb_typeof(v) = 'object'
          and table_backend.ident(v->'id')
          and table_backend.str(v->'title')
          and table_backend.str(v->'text', 50000, true)
          and jsonb_typeof(v->'public') = 'boolean'
        );
        v := table_backend.pick(v, array['id','title','text','public']);
        update table_backend.tables
          set materials = (select coalesce(jsonb_agg(e.s), '[]'::jsonb) from jsonb_array_elements(t.materials) e(s) where e.s->>'id' <> v->>'id') || jsonb_build_array(v),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'delete-material' then
        perform table_backend.require(table_backend.ident(p->'materialId'));
        update table_backend.tables
          set materials = (select coalesce(jsonb_agg(e.s), '[]'::jsonb) from jsonb_array_elements(t.materials) e(s) where e.s->>'id' <> p->>'materialId'),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      -- Normalized journal events
      when 'event' then
        perform table_backend.require(
          table_backend.str(p->'text', 10000)
          and jsonb_typeof(p->'public') = 'boolean'
          and table_backend.str(p->'kind', 80)
        );
        if not director and p->>'kind' <> all(array['message','roll']) then
          raise exception using errcode = '42501', message = 'Игрок может публиковать сообщения и броски';
        end if;
        -- Actor is always auth.uid(). Never interpolate scene or character JSON in logs.
        event_at := clock_timestamp();
        event_id := gen_random_uuid()::text;
        v := jsonb_build_object(
          'id', event_id,
          'at', event_at,
          'actor', actor,
          'text', p->>'text',
          'public', p->'public',
          'kind', p->>'kind'
        );
        insert into table_backend.table_events(table_id, id, payload, created_at)
        values (t.id, event_id, v, event_at);

      when 'event-edit' then
        perform table_backend.require(table_backend.ident(p->'eventId'));
        select e.payload into entry
        from table_backend.table_events e
        where e.table_id = t.id
          and e.id = p->>'eventId'
          and (director or e.payload->'public' = 'true' or e.payload->>'actor' = actor::text)
        for update;
        if not found then
          raise exception using errcode = 'PT404', message = 'Запись не найдена';
        end if;
        if entry->>'kind' is distinct from 'message' or entry->>'actor' is distinct from actor::text then
          raise exception using errcode = '42501', message = 'Нельзя изменить эту запись';
        end if;
        perform table_backend.require(
          table_backend.str(p->'text', 10000)
          and (not p ? 'public' or (director and jsonb_typeof(p->'public') = 'boolean'))
        );
        entry := entry
          || jsonb_build_object('text', btrim(p->>'text'), 'editedAt', clock_timestamp())
          || table_backend.pick(p, array['public']);
        update table_backend.table_events
          set payload = entry
          where table_id = t.id and id = p->>'eventId';

      when 'event-delete' then
        perform table_backend.require(table_backend.ident(p->'eventId'));
        select e.payload into entry
        from table_backend.table_events e
        where e.table_id = t.id
          and e.id = p->>'eventId'
          and (director or e.payload->'public' = 'true' or e.payload->>'actor' = actor::text)
        for update;
        if not found then
          raise exception using errcode = 'PT404', message = 'Запись не найдена';
        end if;
        if entry->>'kind' is distinct from 'message'
           or (entry->>'actor' is distinct from actor::text and not director) then
          raise exception using errcode = '42501', message = 'Нельзя изменить эту запись';
        end if;
        delete from table_backend.table_events where table_id = t.id and id = p->>'eventId';

      -- Offers and trades
      when 'offer-item' then
        target := (p->>'toUserId')::uuid;
        perform table_backend.require(table_backend.ident(p->'heroId') and (not p ? 'templateId' or table_backend.ident(p->'templateId')));
        if target = t.owner_id or not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = target and hero_id = p->>'heroId') then
          raise exception using errcode = 'PT404', message = 'Герой не найден';
        end if;
        v := table_backend.item(p->'item');
        if p ? 'templateId' then
          perform pg_advisory_xact_lock(hashtextextended('template:' || actor::text || ':' || (p->>'templateId'), 0));
          select document into offer from table_backend.templates where user_id = actor and id = p->>'templateId';
          if offer is null or offer->>'kind' <> 'item' then
            raise exception using errcode = 'PT404', message = 'Заготовка не найдена';
          end if;
          v := (v - 'effects') || table_backend.pick(offer->'item', array['effects']);
        end if;
        offer := jsonb_build_object(
          'id', gen_random_uuid()::text,
          'fromUserId', actor,
          'heroId', p->>'heroId',
          'toUserId', target,
          'item', v || '{"equipped":false}',
          'status', 'pending',
          'version', 1
        );
        if p ? 'templateId' then
          offer := offer || jsonb_build_object('templateId', p->>'templateId');
        end if;
        update table_backend.tables
          set offers = offers || jsonb_build_array(offer), revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'answer-offer' then
        perform table_backend.require(table_backend.ident(p->'offerId') and jsonb_typeof(p->'accept') = 'boolean' and table_backend.num(p->'version', 1));
        select e.s into offer from jsonb_array_elements(t.offers) e(s) where e.s->>'id' = p->>'offerId';
        if offer is null or offer->>'toUserId' <> actor::text then
          raise exception using errcode = 'PT404', message = 'Предложение не найдено';
        end if;
        if offer->>'status' <> 'pending' or offer->'version' <> p->'version' then
          raise exception using errcode = 'PT409', message = 'Предложение уже изменено';
        end if;
        if p->'accept' = 'true' then
          if not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = actor and hero_id = offer->>'heroId') then
            raise exception using errcode = 'PT404', message = 'Герой не найден';
          end if;
          select document, updated_at into doc, prev_updated_at
          from public.characters where user_id = actor and id = offer->>'heroId' for update;
          if not found then
            raise exception using errcode = 'PT404', message = 'Герой не найден';
          end if;
          perform table_backend.require(jsonb_typeof(coalesce(doc->'inventory', '[]')) = 'array');
          doc := jsonb_set(doc, '{inventory}', table_backend.inventory_add(coalesce(doc->'inventory', '[]'), offer->'item'));
          next_updated_at := greatest(clock_timestamp(), prev_updated_at + interval '1 microsecond');
          update public.characters
            set document = doc || jsonb_build_object('updatedAt', next_updated_at),
                updated_at = next_updated_at
            where user_id = actor and id = offer->>'heroId';
        end if;
        offer := offer || jsonb_build_object(
          'status', case when p->'accept' = 'true' then 'accepted' else 'declined' end,
          'version', (offer->>'version')::integer + 1
        );
        update table_backend.tables
          set offers = (select jsonb_agg(case when e.s->>'id' = offer->>'id' then offer else e.s end) from jsonb_array_elements(offers) e(s)),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'revoke-offer' then
        perform table_backend.require(table_backend.ident(p->'offerId'));
        select e.s into offer from jsonb_array_elements(t.offers) e(s) where e.s->>'id' = p->>'offerId';
        if offer is null or offer->>'fromUserId' <> actor::text then
          raise exception using errcode = 'PT404', message = 'Предложение не найдено';
        end if;
        if offer->>'status' <> 'pending' then
          raise exception using errcode = 'PT409', message = 'Предложение уже изменено';
        end if;
        update table_backend.tables
          set offers = (
            select jsonb_agg(
              case when e.s->>'id' = offer->>'id'
                then e.s || jsonb_build_object('status', 'revoked', 'version', (e.s->>'version')::integer + 1)
                else e.s
              end
            ) from jsonb_array_elements(offers) e(s)
          ),
          revision = revision + 1,
          updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'create-trade' then
        target := (p->>'toUserId')::uuid;
        perform table_backend.require(table_backend.ident(p->'fromHeroId') and table_backend.ident(p->'toHeroId'));
        if director or target = actor or target = t.owner_id
           or not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = actor and hero_id = p->>'fromHeroId')
           or not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = target and hero_id = p->>'toHeroId') then
          raise exception using errcode = 'PT404', message = 'Участник обмена не найден';
        end if;
        -- Other player's inventory must already be shared to propose requested IDs.
        if not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = target and hero_id = p->>'toHeroId' and visibility->'sections' ? 'inventory')
           and p->'requested' <> '[]' then
          raise exception using errcode = '42501', message = 'Инвентарь закрыт';
        end if;
        v := table_backend.quantities(p->'offered');
        offer := table_backend.quantities(p->'requested');
        perform table_backend.require(jsonb_array_length(v) + jsonb_array_length(offer) > 0);
        perform 1 from public.characters
          where (user_id = actor and id = p->>'fromHeroId') or (user_id = target and id = p->>'toHeroId')
          order by user_id, id for update;
        get diagnostics affected = row_count;
        if affected <> 2 then
          raise exception using errcode = 'PT404', message = 'Герой не найден';
        end if;
        select document into doc from public.characters where user_id = actor and id = p->>'fromHeroId';
        select document into other_doc from public.characters where user_id = target and id = p->>'toHeroId';
        v := table_backend.trade_rows(doc, v);
        offer := table_backend.trade_rows(other_doc, offer);
        trade := jsonb_build_object(
          'id', gen_random_uuid()::text,
          'fromUserId', actor,
          'toUserId', target,
          'fromHeroId', p->>'fromHeroId',
          'toHeroId', p->>'toHeroId',
          'offered', v,
          'requested', offer,
          'confirmations', '[]'::jsonb,
          'status', 'pending'
        );
        update table_backend.tables
          set trades = trades || jsonb_build_array(trade), revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'confirm-trade', 'cancel-trade' then
        perform table_backend.require(table_backend.ident(p->'tradeId'));
        select e.s into trade from jsonb_array_elements(t.trades) e(s) where e.s->>'id' = p->>'tradeId';
        if trade is null or actor::text <> all(array[trade->>'fromUserId', trade->>'toUserId']) then
          raise exception using errcode = 'PT404', message = 'Обмен не найден';
        end if;
        if trade->>'status' <> 'pending' then
          raise exception using errcode = 'PT409', message = 'Обмен уже изменён';
        end if;
        if kind = 'cancel-trade' then
          trade := trade || '{"status":"cancelled"}';
        else
          if not (trade->'confirmations' ? actor::text) then
            trade := jsonb_set(trade, '{confirmations}', trade->'confirmations' || to_jsonb(actor::text));
          end if;
          if jsonb_array_length(trade->'confirmations') = 2 then
            if not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = (trade->>'fromUserId')::uuid and hero_id = trade->>'fromHeroId')
               or not exists(select 1 from table_backend.heroes where table_id = t.id and user_id = (trade->>'toUserId')::uuid and hero_id = trade->>'toHeroId') then
              raise exception using errcode = 'PT404', message = 'Герой не найден';
            end if;
            -- Global row order prevents opposing exchanges from locking in reverse order.
            perform 1 from public.characters
              where (user_id = (trade->>'fromUserId')::uuid and id = trade->>'fromHeroId')
                 or (user_id = (trade->>'toUserId')::uuid and id = trade->>'toHeroId')
              order by user_id, id for update;
            get diagnostics affected = row_count;
            if affected <> 2 then
              raise exception using errcode = 'PT404', message = 'Герой не найден';
            end if;
            select document, updated_at into doc, prev_updated_at
              from public.characters where user_id = (trade->>'fromUserId')::uuid and id = trade->>'fromHeroId';
            select document, updated_at into other_doc, other_updated_at
              from public.characters where user_id = (trade->>'toUserId')::uuid and id = trade->>'toHeroId';
            perform table_backend.available(doc, trade->'offered');
            perform table_backend.available(other_doc, trade->'requested');
            first_move := table_backend.inventory_move(doc, other_doc, trade->'offered');
            moved := table_backend.inventory_move(first_move->'destination', first_move->'source', trade->'requested');
            next_updated_at := greatest(
              clock_timestamp(),
              prev_updated_at + interval '1 microsecond',
              other_updated_at + interval '1 microsecond'
            );
            update public.characters
              set document = (case when user_id = (trade->>'fromUserId')::uuid then moved->'destination' else moved->'source' end)
                             || jsonb_build_object('updatedAt', next_updated_at),
                  updated_at = next_updated_at
              where (user_id = (trade->>'fromUserId')::uuid and id = trade->>'fromHeroId')
                 or (user_id = (trade->>'toUserId')::uuid and id = trade->>'toHeroId');
            trade := trade || '{"status":"accepted"}';
          end if;
        end if;
        update table_backend.tables
          set trades = (select jsonb_agg(case when e.s->>'id' = trade->>'id' then trade else e.s end) from jsonb_array_elements(trades) e(s)),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      -- Board / workspace / drawing commands
      when 'board-grid' then
        update table_backend.tables
          set board = jsonb_set(board, '{grid}', table_backend.board_grid(p)),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-background' then
        perform table_backend.require(p->'assetId' = 'null' or table_backend.board_has_asset(t.id, p->'assetId'));
        update table_backend.tables
          set board = jsonb_set(t.board, '{background}', p->'assetId'),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-show' then
        b := t.board;
        perform table_backend.require(
          table_backend.ident(p->'id')
          and table_backend.board_range(p->'x', 0, 1600)
          and table_backend.board_range(p->'y', 0, 900)
        );
        select m into item_target from jsonb_array_elements(b->'materials') m where m->'id' = p->'id';
        settings := table_backend.board_item_settings(p);
        perform table_backend.require(item_target is null and jsonb_array_length(b->'materials') < 32 and table_backend.str(p->'title'));
        if p->>'kind' = 'image' then
          perform table_backend.require(table_backend.board_has_asset(t.id, p->'assetId'));
          item_target := table_backend.pick(p, array['id','title','kind','x','y','assetId']);
        elsif p->>'kind' = 'counter' then
          perform table_backend.require(
            table_backend.num(p->'value')
            and (not (p ? 'max') or table_backend.num(p->'max', (p->>'value')::bigint))
          );
          item_target := table_backend.pick(p, array['id','title','kind','x','y','value','max']);
        else
          perform table_backend.require(
            p->>'kind' = 'text'
            and table_backend.str(p->'text', 50000)
            and (not (p ? 'markdown') or jsonb_typeof(p->'markdown') = 'boolean')
          );
          item_target := table_backend.pick(p, array['id','title','kind','x','y','text','markdown']);
        end if;
        b := jsonb_set(b, '{materials}', (b->'materials') || jsonb_build_array(item_target || settings));
        update table_backend.tables
          set board = b, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-move', 'board-remove' then
        b := t.board;
        if kind = 'board-move' then
          perform table_backend.require(
            table_backend.ident(p->'id')
            and table_backend.board_range(p->'x', 0, 1600)
            and table_backend.board_range(p->'y', 0, 900)
          );
        end if;
        select m into item_target from jsonb_array_elements(b->'materials') m where m->'id' = p->'id';
        perform table_backend.require(item_target is not null);
        if kind = 'board-remove' then
          b := jsonb_set(b, '{materials}', coalesce((
            select jsonb_agg(m order by position)
            from jsonb_array_elements(b->'materials') with ordinality items(m, position)
            where m->'id' <> p->'id'
          ), '[]'::jsonb));
        else
          placement := item_target || table_backend.pick(p, array['x','y']) || table_backend.board_item_settings(p);
          perform table_backend.board_check_lock(
            (item_target->'settings') || table_backend.pick(item_target, array['x','y']),
            (placement->'settings') || table_backend.pick(placement, array['x','y'])
          );
          b := jsonb_set(b, '{materials}', (
            select jsonb_agg(case when m->'id' = p->'id' then placement else m end order by position)
            from jsonb_array_elements(b->'materials') with ordinality items(m, position)
          ));
        end if;
        update table_backend.tables
          set board = b, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-add-counter' then
        b := t.board;
        perform table_backend.require(
          table_backend.ident(p->'id')
          and table_backend.str(p->'name')
          and table_backend.num(p->'value')
          and (not (p ? 'max') or table_backend.num(p->'max', (p->>'value')::bigint))
          and not exists(select 1 from jsonb_array_elements(b->'counters') c where c->'id' = p->'id')
        );
        b := jsonb_set(b, '{counters}', (b->'counters') || jsonb_build_array(table_backend.pick(p, array['id','name','value','max']) || '{"pinned":true}'));
        update table_backend.tables
          set board = b, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-pin-counter', 'board-unpin-counter' then
        b := t.board;
        perform table_backend.require(table_backend.ident(p->'id') and (not (p ? 'sceneId') or table_backend.ident(p->'sceneId')));
        pin := table_backend.pick(p, array['sceneId','id']);
        if p ? 'sceneId' then
          if kind = 'board-pin-counter' then
            perform table_backend.require(
              table_backend.board_counter(t.scenes, pin) is not null
              and not (b->'pins' @> jsonb_build_array(pin))
            );
            if p ? 'placement' then
              pin := pin || jsonb_build_object('placement', table_backend.board_counter_placement(p->'placement'));
            end if;
            b := jsonb_set(b, '{pins}', (b->'pins') || jsonb_build_array(pin));
          else
            b := jsonb_set(b, '{pins}', coalesce((
              select jsonb_agg(r order by position)
              from jsonb_array_elements(b->'pins') with ordinality items(r, position)
              where not (r @> pin)
            ), '[]'::jsonb));
          end if;
        else
          select c, (position - 1)::integer into item_target, counter_pos
          from jsonb_array_elements(b->'counters') with ordinality items(c, position)
          where c->'id' = p->'id';
          perform table_backend.require(item_target is not null);
          if kind = 'board-pin-counter' and p ? 'placement' and item_target#>'{placement,locked}' is distinct from 'true' then
            b := jsonb_set(b, array['counters', counter_pos::text, 'placement'], table_backend.board_counter_placement(p->'placement'));
          end if;
          b := jsonb_set(b, array['counters', counter_pos::text, 'pinned'], to_jsonb(kind = 'board-pin-counter'));
        end if;
        update table_backend.tables
          set board = b, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-place-counter' then
        b := t.board;
        perform table_backend.require(table_backend.ident(p->'id') and (not (p ? 'sceneId') or table_backend.ident(p->'sceneId')));
        pin := table_backend.pick(p, array['sceneId','id']);
        placement := table_backend.board_counter_placement(p->'placement');
        if p ? 'sceneId' then
          select r, (position - 1)::integer into item_target, counter_pos
          from jsonb_array_elements(b->'pins') with ordinality entries(r, position)
          where r @> pin;
          path := array['pins', counter_pos::text, 'placement'];
        else
          select c, (position - 1)::integer into item_target, counter_pos
          from jsonb_array_elements(b->'counters') with ordinality items(c, position)
          where c->'id' = p->'id';
          perform table_backend.require(item_target->'pinned' = 'true');
          path := array['counters', counter_pos::text, 'placement'];
        end if;
        perform table_backend.require(item_target is not null);
        perform table_backend.board_check_lock(item_target->'placement', placement);
        b := jsonb_set(b, path, placement);
        update table_backend.tables
          set board = b, revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-step-counter' then
        b := t.board;
        perform table_backend.require(
          table_backend.ident(p->'id')
          and (not (p ? 'sceneId') or table_backend.ident(p->'sceneId'))
          and p->'delta' in ('1'::jsonb, '-1'::jsonb)
        );
        pin := table_backend.pick(p, array['sceneId','id']);
        if p ? 'sceneId' then
          perform table_backend.require(b->'pins' @> jsonb_build_array(pin) and table_backend.board_counter(t.scenes, pin) is not null);
          select c, (scene_index - 1)::integer, (counter_index - 1)::integer
          into item_target, scene_pos, counter_pos
          from jsonb_array_elements(t.scenes) with ordinality scenes_e(sc, scene_index)
          cross join lateral jsonb_array_elements(sc->'counters') with ordinality counters_e(c, counter_index)
          where sc->'id' = p->'sceneId' and c->'id' = p->'id';
        else
          select c, (position - 1)::integer into item_target, counter_pos
          from jsonb_array_elements(b->'counters') with ordinality items(c, position)
          where c->'id' = p->'id';
          select m, (position - 1)::integer into selected_material, material_pos
          from jsonb_array_elements(b->'materials') with ordinality entries(m, position)
          where m->'id' = p->'id' and m->>'kind' = 'counter';
          if selected_material is not null then
            item_target := selected_material;
          end if;
        end if;
        perform table_backend.require(item_target is not null);
        counter_value := greatest(0, least(
          coalesce((item_target->>'max')::numeric, 1000000000),
          (item_target->>'value')::numeric + (p->>'delta')::numeric
        ));
        if p ? 'sceneId' then
          path := array[scene_pos::text, 'counters', counter_pos::text, 'value'];
          update table_backend.tables
            set scenes = jsonb_set(scenes, path, to_jsonb(counter_value)),
                revision = revision + 1,
                updated_at = clock_timestamp()
            where id = t.id returning revision into new_rev;
        elsif material_pos is not null then
          b := jsonb_set(b, array['materials', material_pos::text, 'value'], to_jsonb(counter_value));
          update table_backend.tables
            set board = b, revision = revision + 1, updated_at = clock_timestamp()
            where id = t.id returning revision into new_rev;
        else
          b := jsonb_set(b, array['counters', counter_pos::text, 'value'], to_jsonb(counter_value));
          update table_backend.tables
            set board = b, revision = revision + 1, updated_at = clock_timestamp()
            where id = t.id returning revision into new_rev;
        end if;

      when 'board-draw', 'board-undo-stroke' then
        perform table_backend.require(p->'sceneId' = coalesce(t.board->'sceneId', 'null'::jsonb));
        strokes := coalesce(t.board->'strokes', '[]'::jsonb);
        if kind = 'board-draw' then
          new_stroke := table_backend.board_stroke(p->'stroke');
          perform table_backend.require(
            jsonb_array_length(strokes) < 128
            and not exists(select from jsonb_array_elements(strokes) mark where mark->'id' = new_stroke->'id')
          );
          strokes := strokes || jsonb_build_array(new_stroke);
        else
          perform table_backend.require(table_backend.ident(p->'id') and strokes#>'{-1,id}' = p->'id');
          strokes := strokes - (-1);
        end if;
        update table_backend.tables
          set board = jsonb_set(board, '{strokes}', strokes),
              revision = revision + 1,
              updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      when 'board-start-scene' then
        if p->'sceneId' = 'null' and not (p ? 'scene') then
          update table_backend.tables
            set board = table_backend.board_switch_layout(t.board, null, null),
                revision = revision + 1,
                updated_at = clock_timestamp()
            where id = t.id returning revision into new_rev;
        else
          if p ? 'scene' then
            selected := table_backend.scene(p->'scene');
            perform table_backend.require(not exists(select from jsonb_array_elements(t.scenes) e(sc) where e.sc->'id' = selected->'id'));
            t.scenes := t.scenes || jsonb_build_array(selected);
          else
            perform table_backend.require(table_backend.ident(p->'sceneId'));
            select e.sc into selected from jsonb_array_elements(t.scenes) e(sc) where e.sc->'id' = p->'sceneId';
            if not found then
              raise exception using errcode = 'PT404', message = 'Сцена не найдена';
            end if;
          end if;
          selected := selected || '{"status":"active","published":true}';
          next_board := table_backend.board_switch_layout(t.board, selected->>'id', selected->'layout');
          update table_backend.tables
            set board = next_board,
                scenes = (
                  select jsonb_agg(case when entries.sc->'id' = selected->'id' then selected else entries.sc end order by position)
                  from jsonb_array_elements(t.scenes) with ordinality entries(sc, position)
                ),
                revision = revision + 1,
                updated_at = clock_timestamp()
            where id = t.id returning revision into new_rev;
        end if;

      -- Combat commands
      when 'combat-start', 'combat-next-round', 'combat-start-turn', 'combat-end-turn' then
        s := table_backend.combat_scene(t);
        if s is null or s->'id' is distinct from p->'sceneId' then
          raise exception using errcode = 'PT409', message = 'Сначала откройте сцену боя';
        end if;
        battle := t.combat;
        side := p->>'side';
        initiative := p->>'initiative';
        if kind in ('combat-start-turn', 'combat-end-turn') then
          perform table_backend.require(side in ('heroes','enemies') and table_backend.ident(p->'id'));
          if (side = 'heroes' and (director or p->>'id' <> actor::text))
             or (side = 'enemies' and not director) then
            raise exception using errcode = '42501', message = 'Нельзя управлять чужим ходом';
          end if;
        end if;

        if kind = 'combat-start' then
          perform table_backend.require(initiative in ('heroes','enemies'));
          if battle is not null then
            raise exception using errcode = 'PT409', message = 'Бой уже начался';
          end if;
          battle := jsonb_build_object(
            'id', op,
            'sceneId', s->'id',
            'round', 1,
            'initiative', initiative,
            'nextSide', initiative,
            'active', null,
            'heroTurns', '[]'::jsonb,
            'enemyTurns', '[]'::jsonb
          );
        else
          if battle is null or battle->'id' is distinct from p->'combatId' then
            raise exception using errcode = 'PT409', message = 'Этот бой уже недоступен';
          end if;
          if kind = 'combat-next-round' then
            battle := battle || jsonb_build_object(
              'round', (battle->>'round')::integer + 1,
              'active', null,
              'nextSide', battle->'initiative',
              'enemyTurns', '[]'::jsonb
            );
          else
            available := table_backend.combat_availability(t, s, battle);
            active_turn := available->'active';
            if kind = 'combat-end-turn' then
              if active_turn->'id' is distinct from p->'id' or active_turn->>'side' is distinct from side then
                raise exception using errcode = 'PT409', message = 'Этот ход не начат';
              end if;
              battle := battle || jsonb_build_object(
                'active', null,
                'nextSide', case when side = 'heroes' then 'enemies' else 'heroes' end
              );
            else
              if available->>'side' is distinct from side or active_turn <> 'null' then
                raise exception using errcode = 'PT409', message = 'Сейчас нельзя начать этот ход';
              end if;
              if side = 'heroes' then
                perform table_backend.require(table_backend.ident(p->'heroId'));
                if not available->'heroes' @> jsonb_build_array(jsonb_build_object('id', p->'id', 'heroId', p->'heroId')) then
                  raise exception using errcode = 'PT409', message = 'Герой уже сходил или недоступен';
                end if;
                battle := jsonb_set(battle, '{heroTurns}', battle->'heroTurns' || jsonb_build_array(
                  jsonb_build_object('userId', p->'id', 'heroId', p->'heroId', 'round', battle->'round')
                ));
                active_turn := jsonb_build_object('id', p->'id', 'heroId', p->'heroId', 'side', side);
              else
                if not available->'enemies' @> jsonb_build_array(p->'id') then
                  raise exception using errcode = 'PT409', message = 'Участник уже сходил или недоступен';
                end if;
                battle := jsonb_set(battle, '{enemyTurns}', battle->'enemyTurns' || jsonb_build_array(p->'id'));
                active_turn := jsonb_build_object('id', p->'id', 'side', side);
              end if;
              battle := jsonb_set(battle, '{active}', active_turn);
            end if;
          end if;
        end if;

        if kind in ('combat-start', 'combat-next-round') then
          s := jsonb_set(s, '{combatants}', (
            select coalesce(jsonb_agg(unit || '{"turn":"ready","reactionUsed":false}' order by pos), '[]'::jsonb)
            from jsonb_array_elements(s->'combatants') with ordinality units(unit, pos)
          ));
          update table_backend.tables
            set combat = battle,
                scenes = (
                  select jsonb_agg(case when scene->'id' = s->'id' then s else scene end order by pos)
                  from jsonb_array_elements(t.scenes) with ordinality entries(scene, pos)
                ),
                revision = revision + 1,
                updated_at = clock_timestamp()
            where id = t.id returning revision into new_rev;
        else
          update table_backend.tables
            set combat = battle, revision = revision + 1, updated_at = clock_timestamp()
            where id = t.id returning revision into new_rev;
        end if;

      -- Companion commands
      when 'save-companion', 'delete-companion' then
        if kind = 'save-companion' then
          companion := p->'companion';
          perform table_backend.require(
            jsonb_typeof(companion) = 'object'
            and table_backend.ident(companion->'id')
            and table_backend.str(companion->'name', 160)
            and (not companion ? 'sourceId' or table_backend.str(companion->'sourceId', 200))
            and table_backend.num(companion->'stamina')
            and table_backend.num(companion->'maxStamina', 1)
          );
          perform table_backend.require(
            (companion->>'stamina')::numeric <= (companion->>'maxStamina')::numeric
            and (companion->>'maxStamina')::numeric <= 9999
          );
          companion := table_backend.pick(companion, array['id','sourceId','stamina','maxStamina'])
                       || jsonb_build_object('name', btrim(companion->>'name'));
          companion_id := companion->'id';
          if not exists(select from jsonb_array_elements(t.companions) c where c->'id' = companion_id) then
            if jsonb_array_length(t.companions) >= 50 then
              raise exception using errcode = 'PT409', message = 'На столе уже 50 спутников';
            end if;
            t.companions := t.companions || jsonb_build_array(companion);
          end if;
        else
          perform table_backend.require(table_backend.ident(p->'companionId'));
          companion_id := p->'companionId';
          if not exists(select from jsonb_array_elements(t.companions) c where c->'id' = companion_id) then
            raise exception using errcode = 'PT404', message = 'Спутник не найден';
          end if;
        end if;
        update table_backend.tables
          set companions = (
            select coalesce(jsonb_agg(case when value->'id' = companion_id then companion else value end order by pos), '[]'::jsonb)
            from jsonb_array_elements(t.companions) with ordinality c(value, pos)
            where kind = 'save-companion' or value->'id' <> companion_id
          ),
          revision = revision + 1,
          updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;

      else
        raise exception using errcode = '22023', message = 'Неизвестная команда';
    end case;

    if kind <> 'delete' then
      if new_rev is null then
        update table_backend.tables
          set revision = revision + 1, updated_at = clock_timestamp()
          where id = t.id returning revision into new_rev;
      end if;
      insert into public.table_signals values (t.id, new_rev)
        on conflict (id) do update set revision = excluded.revision;
    end if;
  end if;

  insert into table_backend.operations (user_id, operation_id, input, input_hash, result_table_id)
  values (actor, op, null, op_hash, case when kind in ('delete', 'leave') then null else t.id end);

  if kind in ('delete', 'leave') then
    return null;
  end if;
  return public.table_read(t.id);
exception when invalid_text_representation or numeric_value_out_of_range then
  raise exception using errcode = '22023', message = 'Некорректные данные';
end $$;

-- 6. Drop obsolete RPC wrapper layers replaced by the flattened functions.
drop function if exists table_backend.table_read_before_board(text);
drop function if exists table_backend.table_command_before_journal_companions(text, jsonb);
drop function if exists table_backend.table_command_before_combat(text, jsonb);
drop function if exists table_backend.table_command_before_workspace(text, jsonb);
drop function if exists table_backend.table_command_before_board(text, jsonb);

-- 7. Permissions & security hygiene.
revoke all on function table_backend.operation_hash(jsonb),
  table_backend.prune_old_operations(interval) from public, anon, authenticated;

revoke all on function public.table_read(text),
  public.table_command(text, jsonb),
  public.table_events_since(text, bigint, integer) from public, anon, authenticated;

grant execute on function public.table_read(text),
  public.table_command(text, jsonb),
  public.table_events_since(text, bigint, integer) to authenticated;

commit;
