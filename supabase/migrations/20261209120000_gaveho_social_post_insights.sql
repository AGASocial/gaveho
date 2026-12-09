-- Time-series Instagram (and skipped TikTok) insights snapshots per published social post.
-- Additive only. RLS enabled with NO policies: only the service role (server) can read/write,
-- matching gaveho_social_accounts / gaveho_social_posts.

create table public.gaveho_social_post_insights (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.gaveho_social_posts(id) on delete cascade,
  account_id uuid references public.gaveho_social_accounts(id) on delete cascade,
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
