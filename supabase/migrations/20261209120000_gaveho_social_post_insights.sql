-- Time-series Instagram (and skipped TikTok) insights snapshots per published social post.
-- Additive only. RLS enabled with NO policies: only the service role (server) can read/write.
-- Defense-in-depth REVOKE matches newer gaveho_* tables (agent keys / uploads).
-- Retention: gaveho_purge_old_insights_snapshots (365d, keep latest per post) runs at end of sync.

create table public.gaveho_social_post_insights (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.gaveho_social_posts(id) on delete cascade,
  account_id uuid not null references public.gaveho_social_accounts(id) on delete cascade,
  captured_at timestamptz not null default now(),
  status text not null check (status in ('ok', 'error', 'skipped')),
  error_code text null,
  error_message text null,
  views bigint null,
  reach bigint null,
  likes bigint null,
  comments bigint null,
  saved bigint null,
  shares bigint null,
  total_interactions bigint null,
  avg_watch_time_ms bigint null,
  video_view_total_time_ms bigint null,
  raw jsonb null
);

alter table public.gaveho_social_post_insights enable row level security;

revoke all on table public.gaveho_social_post_insights from anon, authenticated;

create index gaveho_social_post_insights_post_captured_idx
  on public.gaveho_social_post_insights (post_id, captured_at desc);

create index gaveho_social_post_insights_captured_idx
  on public.gaveho_social_post_insights (captured_at);

-- Latest snapshot per post (DISTINCT ON). Invoker RLS applies on the base table.
create or replace view public.gaveho_social_post_insights_latest
with (security_invoker = true)
as
select distinct on (post_id)
  id,
  post_id,
  account_id,
  captured_at,
  status,
  error_code,
  error_message,
  views,
  reach,
  likes,
  comments,
  saved,
  shares,
  total_interactions,
  avg_watch_time_ms,
  video_view_total_time_ms,
  raw
from public.gaveho_social_post_insights
order by post_id, captured_at desc;

revoke all on public.gaveho_social_post_insights_latest from anon, authenticated;

-- Single-row lease lock so cron + "Actualizar ahora" cannot run Meta sync in parallel.
-- PostgREST/RPC calls are separate transactions; a session advisory lock would not persist.
create table public.gaveho_social_insights_sync_lock (
  id text primary key default 'global' check (id = 'global'),
  locked_until timestamptz null,
  run_id uuid null
);

insert into public.gaveho_social_insights_sync_lock (id, locked_until, run_id)
values ('global', null, null)
on conflict (id) do nothing;

alter table public.gaveho_social_insights_sync_lock enable row level security;

revoke all on table public.gaveho_social_insights_sync_lock from anon, authenticated;

-- Acquire only if the lease is expired (or never held). Returns run_id on success, null if busy.
create or replace function public.gaveho_acquire_insights_sync_lock(
  p_lease_seconds integer default 600
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_run_id uuid := gen_random_uuid();
  updated integer;
begin
  update public.gaveho_social_insights_sync_lock
  set locked_until = now() + make_interval(secs => greatest(60, least(coalesce(p_lease_seconds, 600), 1800))),
      run_id = new_run_id
  where id = 'global'
    and (locked_until is null or locked_until < now());
  get diagnostics updated = row_count;
  if updated > 0 then
    return new_run_id;
  end if;
  return null;
end;
$$;

revoke all on function public.gaveho_acquire_insights_sync_lock(integer) from public, anon, authenticated;
grant execute on function public.gaveho_acquire_insights_sync_lock(integer) to service_role;

-- Release only the run that holds the lease (no-op / false if stolen or already released).
create or replace function public.gaveho_release_insights_sync_lock(p_run_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated integer;
begin
  if p_run_id is null then
    return false;
  end if;
  update public.gaveho_social_insights_sync_lock
  set locked_until = null,
      run_id = null
  where id = 'global'
    and run_id = p_run_id;
  get diagnostics updated = row_count;
  return updated > 0;
end;
$$;

revoke all on function public.gaveho_release_insights_sync_lock(uuid) from public, anon, authenticated;
grant execute on function public.gaveho_release_insights_sync_lock(uuid) to service_role;

-- Extend the lease for the run that currently holds it (between accounts during a long sync).
create or replace function public.gaveho_renew_insights_sync_lock(
  p_run_id uuid,
  p_lease_seconds integer default 600
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated integer;
begin
  if p_run_id is null then
    return false;
  end if;
  update public.gaveho_social_insights_sync_lock
  set locked_until = now() + make_interval(secs => greatest(60, least(coalesce(p_lease_seconds, 600), 1800)))
  where id = 'global'
    and run_id = p_run_id;
  get diagnostics updated = row_count;
  return updated > 0;
end;
$$;

revoke all on function public.gaveho_renew_insights_sync_lock(uuid, integer) from public, anon, authenticated;
grant execute on function public.gaveho_renew_insights_sync_lock(uuid, integer) to service_role;

-- Published posts for one account that still have no insights snapshot (anti-join).
-- Used by sync backfill so older never-captured posts stay reachable past the newest N.
-- service_role only (defense-in-depth; base table has RLS + no policies).
create or replace function public.gaveho_list_uncaptured_published_posts(
  p_account_id uuid,
  p_limit integer default 80
)
returns table (
  id uuid,
  account_id uuid,
  platform text,
  media_type text,
  published_media_id text,
  published_at timestamptz,
  published_permalink text
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    p.id,
    p.account_id,
    p.platform,
    p.media_type,
    p.published_media_id,
    p.published_at,
    p.published_permalink
  from public.gaveho_social_posts as p
  where p.account_id = p_account_id
    and p.status = 'published'
    -- Instagram rows without media id can never sync; exclude so they do not fill the RPC cap.
    and (p.platform <> 'instagram' or p.published_media_id is not null)
    and not exists (
      select 1
      from public.gaveho_social_post_insights as i
      where i.post_id = p.id
    )
  order by p.published_at desc nulls last, p.id
  limit greatest(1, least(coalesce(p_limit, 80), 320));
$$;

revoke all on function public.gaveho_list_uncaptured_published_posts(uuid, integer)
  from public, anon, authenticated;
grant execute on function public.gaveho_list_uncaptured_published_posts(uuid, integer)
  to service_role;

-- Retention: delete snapshots older than p_retain_days, but always keep the latest
-- row per post (so a post that stopped refreshing still has one history point).
-- service_role only; called at end of insights sync (non-fatal on error in app code).
create or replace function public.gaveho_purge_old_insights_snapshots(
  p_retain_days integer default 365
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted integer;
  retain_days integer := greatest(1, least(coalesce(p_retain_days, 365), 3650));
begin
  delete from public.gaveho_social_post_insights as i
  where i.captured_at < now() - make_interval(days => retain_days)
    and exists (
      select 1
      from public.gaveho_social_post_insights as newer
      where newer.post_id = i.post_id
        and newer.captured_at > i.captured_at
    );
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;

revoke all on function public.gaveho_purge_old_insights_snapshots(integer)
  from public, anon, authenticated;
grant execute on function public.gaveho_purge_old_insights_snapshots(integer)
  to service_role;
