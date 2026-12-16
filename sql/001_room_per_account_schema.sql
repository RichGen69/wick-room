-- Wick Room: per-account universe schema (Postgres + pgvector, Supabase-ready)
-- 001_room_per_account_schema.sql
--
-- Isolation model: every row carries account_id. Row-Level Security is
-- enabled on every table and policies only allow a row when
-- auth.uid() = account_id (Supabase Auth). Service-role access bypasses RLS
-- by design in Supabase and must therefore only ever run server-side.
-- This file is a migration to apply to a real database; nothing in the
-- TypeScript codebase claims this database exists until it is provisioned
-- and wired (see README "Production boundaries").

create extension if not exists pgcrypto;
create extension if not exists vector;

-- ---------------------------------------------------------------------------
-- account_universes: one contained world per account
-- ---------------------------------------------------------------------------
create table if not exists public.account_universes (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null unique,
  name        text not null default 'The Room',
  -- Charter flags are data, not suggestions: containment defaults ON and
  -- external publishing defaults OFF. Application code enforces these too;
  -- the checks below stop a stray write from quietly weakening them.
  containment_mode text not null default 'IN_WORLD_ONLY'
    check (containment_mode = 'IN_WORLD_ONLY'),
  external_publishing_enabled boolean not null default false
    check (external_publishing_enabled = false),
  settings    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- character_dna: identity + bond state + optional memory embedding
-- ---------------------------------------------------------------------------
create table if not exists public.character_dna (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null,
  universe_id  uuid not null references public.account_universes (id) on delete cascade,
  character_key text not null,
  name         text not null,
  title        text,
  dna          jsonb not null default '{}'::jsonb,
  -- 4-axis bond, each axis bounded to [0, 1]; drift is gradual in app code.
  bond_affection double precision not null default 0.2 check (bond_affection between 0 and 1),
  bond_trust     double precision not null default 0.2 check (bond_trust between 0 and 1),
  bond_intimacy  double precision not null default 0.1 check (bond_intimacy between 0 and 1),
  bond_respect   double precision not null default 0.3 check (bond_respect between 0 and 1),
  -- skill name -> xp, e.g. {"piano": 120}
  skills       jsonb not null default '{}'::jsonb,
  -- Taught lessons the character has actually been given in-world.
  lessons      jsonb not null default '[]'::jsonb,
  -- Memory embedding; dimension must match the embedding model chosen at
  -- wiring time (1536 shown as the common default — change deliberately).
  memory_embedding vector(1536),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (account_id, character_key)
);

create index if not exists character_dna_account_idx
  on public.character_dna (account_id);
create index if not exists character_dna_universe_idx
  on public.character_dna (universe_id);
-- Approximate nearest-neighbour over memory embeddings (cosine).
create index if not exists character_dna_embedding_idx
  on public.character_dna using hnsw (memory_embedding vector_cosine_ops);

-- ---------------------------------------------------------------------------
-- ledger_events: append-only record of what happened in the world
-- ---------------------------------------------------------------------------
create table if not exists public.ledger_events (
  id           uuid primary key default gen_random_uuid(),
  account_id   uuid not null,
  universe_id  uuid not null references public.account_universes (id) on delete cascade,
  character_id uuid references public.character_dna (id) on delete set null,
  event_type   text not null check (event_type in (
    'turn', 'bond_drift', 'lesson_taught', 'skill_xp',
    'containment_block', 'world_object_change', 'rumor_quarantined'
  )),
  payload      jsonb not null default '{}'::jsonb,
  created_at   timestamptz not null default now()
  -- No updated_at: ledger rows are never edited (enforced below).
);

create index if not exists ledger_events_account_created_idx
  on public.ledger_events (account_id, created_at desc);
create index if not exists ledger_events_universe_created_idx
  on public.ledger_events (universe_id, created_at desc);

-- Append-only enforcement at the database level, not just by convention.
create or replace function public.ledger_events_append_only()
returns trigger
language plpgsql
as $$
begin
  raise exception 'ledger_events is append-only';
end;
$$;

drop trigger if exists ledger_events_no_update on public.ledger_events;
create trigger ledger_events_no_update
  before update or delete on public.ledger_events
  for each row execute function public.ledger_events_append_only();

-- ---------------------------------------------------------------------------
-- world_objects: things that exist inside the contained world
-- ---------------------------------------------------------------------------
create table if not exists public.world_objects (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null,
  universe_id uuid not null references public.account_universes (id) on delete cascade,
  object_key  text not null,
  kind        text not null,
  name        text not null,
  state       jsonb not null default '{}'::jsonb,
  position    jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (account_id, universe_id, object_key)
);

create index if not exists world_objects_account_idx
  on public.world_objects (account_id);
create index if not exists world_objects_universe_idx
  on public.world_objects (universe_id);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists account_universes_touch on public.account_universes;
create trigger account_universes_touch
  before update on public.account_universes
  for each row execute function public.touch_updated_at();

drop trigger if exists character_dna_touch on public.character_dna;
create trigger character_dna_touch
  before update on public.character_dna
  for each row execute function public.touch_updated_at();

drop trigger if exists world_objects_touch on public.world_objects;
create trigger world_objects_touch
  before update on public.world_objects
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Row-Level Security: per-account isolation on every table
-- ---------------------------------------------------------------------------
alter table public.account_universes enable row level security;
alter table public.character_dna     enable row level security;
alter table public.ledger_events     enable row level security;
alter table public.world_objects     enable row level security;

-- account_universes: owner-only, all operations.
drop policy if exists account_universes_owner on public.account_universes;
create policy account_universes_owner on public.account_universes
  for all
  using (auth.uid() = account_id)
  with check (auth.uid() = account_id);

-- character_dna: owner-only, all operations.
drop policy if exists character_dna_owner on public.character_dna;
create policy character_dna_owner on public.character_dna
  for all
  using (auth.uid() = account_id)
  with check (auth.uid() = account_id);

-- ledger_events: owner may read and append, never update/delete
-- (no update/delete policy exists, and the trigger blocks even service code
-- paths that reach the table as the owner; service-role remains a server
-- responsibility).
drop policy if exists ledger_events_owner_select on public.ledger_events;
create policy ledger_events_owner_select on public.ledger_events
  for select
  using (auth.uid() = account_id);

drop policy if exists ledger_events_owner_insert on public.ledger_events;
create policy ledger_events_owner_insert on public.ledger_events
  for insert
  with check (auth.uid() = account_id);

-- world_objects: owner-only, all operations.
drop policy if exists world_objects_owner on public.world_objects;
create policy world_objects_owner on public.world_objects
  for all
  using (auth.uid() = account_id)
  with check (auth.uid() = account_id);
