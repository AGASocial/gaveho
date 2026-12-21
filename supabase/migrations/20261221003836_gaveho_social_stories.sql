-- Instagram Stories (24 h): photo or video, one media item per post (media_urls[1]).
-- Additive and idempotent. NOT applied automatically — apply with Supabase tooling before/with deploy.
--
-- media_type = 'story' is Instagram-only. TikTok and YouTube stay restricted to media_type = 'reel'.
-- Video stories reuse container_id / container_created_at so a slow Meta process can resume from the cron
-- the same way Reels do.

alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_media_type_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_media_type_check check (media_type in ('image', 'reel', 'story'));

alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_story_single_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_story_single_check check (media_type <> 'story' or cardinality(media_urls) = 1);

alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_story_instagram_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_story_instagram_check check (media_type <> 'story' or platform = 'instagram');

-- Keep TikTok/YouTube on videos even after story is added to the media_type check.
alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_tiktok_video_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_tiktok_video_check check (platform <> 'tiktok' or media_type = 'reel');

alter table public.gaveho_social_posts drop constraint if exists gaveho_social_posts_youtube_video_check;
alter table public.gaveho_social_posts
  add constraint gaveho_social_posts_youtube_video_check check (platform <> 'youtube' or media_type = 'reel');

-- Claim due scheduled posts + in-flight reel/story publishes (IG container / TikTok publish_id /
-- YouTube resumable session). Story rows with a container_id resume even when the media is a photo
-- whose container is still IN_PROGRESS; video stories may still be processing at Meta.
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
          and post.media_type in ('reel', 'story')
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
