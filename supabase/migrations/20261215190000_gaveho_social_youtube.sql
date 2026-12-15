-- YouTube publishing (Google OAuth + YouTube Data API v3 resumable upload).
-- Additive and idempotent. NOT applied automatically — apply with Supabase tooling before/with deploy.
--
-- Accounts: platform = 'youtube', api_host = 'youtube'; channel id in ig_user_id (keeps unique
-- (platform, ig_user_id) for reconnect upserts). Refresh tokens encrypted with SOCIAL_TOKEN_ENCRYPTION_KEY.
-- needs_reconnect flags revoked/invalid_grant so the admin UI can show Reconectar.
--
-- Posts: youtube_options (title, privacy, tags, warnings…); upload session URI + bytes_uploaded are
-- server-only resume state (never expose via agent API selects). Videos only (media_type = reel).
-- youtube_upload_stall_count tracks consecutive claims with no byte progress (ceiling → fail).
-- Publisher claim includes youtube so the */15 cron continues unfinished resumable uploads.

-- ---------- accounts ----------
alter table public.gaveho_social_accounts
  add column if not exists needs_reconnect boolean not null default false;

alter table public.gaveho_social_accounts drop constraint if exists gaveho_social_accounts_platform_check;
alter table public.gaveho_social_accounts
  add constraint gaveho_social_accounts_platform_check check (platform in ('instagram', 'tiktok', 'youtube'));

alter table public.gaveho_social_accounts drop constraint if exists gaveho_social_accounts_api_host_check;
alter table public.gaveho_social_accounts
  add constraint gaveho_social_accounts_api_host_check check (api_host in ('instagram', 'facebook', 'tiktok', 'youtube'));

-- ---------- posts ----------
alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_platform_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_platform_check check (platform in ('instagram', 'tiktok', 'youtube'));

alter table public.gaveho_social_posts
  add column if not exists youtube_options jsonb;

-- Named check so it applies even when the column already existed without a check (ADD COLUMN IF NOT EXISTS skips inline checks).
alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_youtube_options_object_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_youtube_options_object_check
  check (youtube_options is null or jsonb_typeof(youtube_options) = 'object');

alter table public.gaveho_social_posts
  add column if not exists youtube_upload_session_uri text;

alter table public.gaveho_social_posts
  add column if not exists youtube_bytes_uploaded bigint
  check (youtube_bytes_uploaded is null or youtube_bytes_uploaded >= 0);

alter table public.gaveho_social_posts
  add column if not exists youtube_upload_stall_count integer not null default 0
  check (youtube_upload_stall_count >= 0);

alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_youtube_video_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_youtube_video_check check (platform <> 'youtube' or media_type = 'reel');

-- Claim due scheduled posts + in-flight reel publishes (IG container / TikTok publish_id /
-- YouTube resumable session). YouTube rows with a session URI resume even when container_id is
-- still the opaque marker or null until the video id is known.
drop function if exists public.gaveho_claim_due_social_posts(integer);
create function public.gaveho_claim_due_social_posts(batch_size integer default 3)
returns table (
  id uuid, account_id uuid, caption text, media_urls text[], media_type text,
  cover_url text, thumb_offset integer, share_to_feed boolean, container_id text, container_created_at timestamptz,
  platform text, tiktok_options jsonb, youtube_options jsonb,
  youtube_upload_session_uri text, youtube_bytes_uploaded bigint,
  youtube_upload_stall_count integer, publish_attempts integer
)
language sql
security invoker
set search_path = ''
as $$
  with due as (
    select post.id
    from public.gaveho_social_posts as post
    where post.platform in ('instagram', 'tiktok', 'youtube')
      and (
        (post.status = 'scheduled' and post.scheduled_at <= now())
        or (
          post.status = 'publishing'
          and post.media_type = 'reel'
          and (
            post.container_id is not null
            or post.youtube_upload_session_uri is not null
          )
          and post.last_attempt_at < now() - interval '2 minutes'
        )
      )
    order by coalesce(post.scheduled_at, post.created_at), post.id
    for update skip locked
    limit greatest(1, least(batch_size, 10))
  )
  update public.gaveho_social_posts as post
  set status = 'publishing',
      publish_attempts = post.publish_attempts + 1,
      last_attempt_at = now(),
      error = null
  from due
  where post.id = due.id
  returning post.id, post.account_id, post.caption, post.media_urls, post.media_type,
            post.cover_url, post.thumb_offset, post.share_to_feed, post.container_id, post.container_created_at,
            post.platform, post.tiktok_options, post.youtube_options,
            post.youtube_upload_session_uri, post.youtube_bytes_uploaded,
            post.youtube_upload_stall_count, post.publish_attempts;
$$;
revoke all on function public.gaveho_claim_due_social_posts(integer) from public, anon, authenticated;
grant execute on function public.gaveho_claim_due_social_posts(integer) to service_role;
