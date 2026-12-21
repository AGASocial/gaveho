-- Instagram Story insights: persist metrics before Meta drops them at 24 h.
-- Additive and idempotent. NOT applied automatically — apply with Supabase tooling before/with deploy.
--
-- Story media metrics are only available for 24 hours. Snapshots must be captured while the
-- Story is live; story_metrics_finalized_at stops further polls after the window closes.
-- Partial index supports the pre-24h capture job (unfinalized published Instagram Stories).

alter table public.gaveho_social_post_insights
  add column if not exists replies bigint null,
  add column if not exists navigation bigint null,
  add column if not exists taps_forward bigint null,
  add column if not exists taps_back bigint null,
  add column if not exists exits bigint null,
  add column if not exists swipe_forward bigint null,
  add column if not exists follows bigint null,
  add column if not exists profile_visits bigint null;

alter table public.gaveho_social_posts
  add column if not exists story_metrics_finalized_at timestamptz null;

create index if not exists gaveho_social_posts_active_stories_idx
  on public.gaveho_social_posts (published_at desc)
  where platform = 'instagram'
    and media_type = 'story'
    and status = 'published'
    and story_metrics_finalized_at is null;

-- Latest snapshot per post (DISTINCT ON). Invoker RLS applies on the base table.
-- Recreate so the 8 Story columns are included; append after existing columns.
-- Stories prefer the newest status='ok' row so a later error/skipped snapshot
-- cannot hide captured metrics. Reels/Images/TikTok/YouTube keep newest-any-status.
create or replace view public.gaveho_social_post_insights_latest
with (security_invoker = true)
as
select distinct on (i.post_id)
  i.id,
  i.post_id,
  i.account_id,
  i.captured_at,
  i.status,
  i.error_code,
  i.error_message,
  i.views,
  i.reach,
  i.likes,
  i.comments,
  i.saved,
  i.shares,
  i.total_interactions,
  i.avg_watch_time_ms,
  i.video_view_total_time_ms,
  i.raw,
  i.replies,
  i.navigation,
  i.taps_forward,
  i.taps_back,
  i.exits,
  i.swipe_forward,
  i.follows,
  i.profile_visits
from public.gaveho_social_post_insights i
join public.gaveho_social_posts p on p.id = i.post_id
order by i.post_id,
         case when p.media_type = 'story' and i.status = 'ok' then 0 else 1 end,
         i.captured_at desc;

revoke all on public.gaveho_social_post_insights_latest from public, anon, authenticated;
grant select on public.gaveho_social_post_insights_latest to service_role;

-- Published posts for one account that still have no insights snapshot (anti-join).
-- Finalized Stories are excluded so expired media does not refill the uncaptured cap.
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
    and not (p.media_type = 'story' and p.story_metrics_finalized_at is not null)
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

-- Retention: delete snapshots older than p_retain_days, keep the latest row per post,
-- and for Stories also keep the newest status='ok' row even if a newer failure exists.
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
    )
    and not (
      i.status = 'ok'
      and exists (
        select 1
        from public.gaveho_social_posts as p
        where p.id = i.post_id
          and p.media_type = 'story'
      )
      and not exists (
        select 1
        from public.gaveho_social_post_insights as newer_ok
        where newer_ok.post_id = i.post_id
          and newer_ok.status = 'ok'
          and newer_ok.captured_at > i.captured_at
      )
    );
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;

revoke all on function public.gaveho_purge_old_insights_snapshots(integer)
  from public, anon, authenticated;
grant execute on function public.gaveho_purge_old_insights_snapshots(integer)
  to service_role;
