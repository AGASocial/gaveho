-- Producer identity + generation/prompt context on social posts.
-- Additive and idempotent. Apply before deploy so agent writes can persist the new columns.
-- App code tolerates missing columns: reads fall back; writes that send producer/generation_context return 503.

alter table public.gaveho_social_posts
  add column if not exists agent_key_id uuid null references public.gaveho_social_agent_keys(id) on delete set null;

alter table public.gaveho_social_posts
  add column if not exists producer text null;

alter table public.gaveho_social_posts
  add column if not exists generation_context jsonb null;

comment on column public.gaveho_social_posts.agent_key_id is
  'Agent API key that created the post; null for the legacy env key or admin-created rows. ON DELETE SET NULL.';

comment on column public.gaveho_social_posts.producer is
  'Producer slug (lowercase, [a-z0-9._-], max 64). Distinct from the creating API key.';

comment on column public.gaveho_social_posts.generation_context is
  'Optional JSON object of creative/prompt context (script, image prompts, voice, pacing, …). App validates ≤100 KiB; CHECK allows ≤128 KiB.';

do $$
begin
  alter table public.gaveho_social_posts
    add constraint gaveho_social_posts_producer_slug_check
    check (
      producer is null
      or producer ~ '^[a-z0-9][a-z0-9._-]{0,63}$'
    );
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_posts
    add constraint gaveho_social_posts_generation_context_object_check
    check (
      generation_context is null
      or (
        jsonb_typeof(generation_context) = 'object'
        and octet_length(generation_context::text) <= 131072
      )
    );
exception
  when duplicate_object then null;
end $$;

create index if not exists idx_gaveho_social_posts_producer
  on public.gaveho_social_posts (account_id, producer);

-- Safe backfill: only rows that still have producer IS NULL.
-- (a) metadata.producer → slug (lowercase, spaces to '-'); skip values that cannot normalize.
do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'gaveho_social_posts'
      and column_name = 'metadata'
  ) then
    update public.gaveho_social_posts p
    set producer = n.slug
    from (
      select
        id,
        regexp_replace(lower(btrim(metadata->>'producer')), '\s+', '-', 'g') as slug
      from public.gaveho_social_posts
      where producer is null
        and jsonb_typeof(metadata->'producer') = 'string'
        and btrim(metadata->>'producer') <> ''
    ) n
    where p.id = n.id
      and p.producer is null
      and n.slug ~ '^[a-z0-9][a-z0-9._-]{0,63}$';
  end if;
end $$;

-- (b) GAVEHO daily series / content-log permalinks → producer = 'gaveho'.
-- Permalinks may differ by trailing slash, query string, hash, or www; normalize both sides
-- (strip scheme/www/query/hash/trailing slash; host lowercased; path case preserved).
do $$
begin
  update public.gaveho_social_posts p
  set producer = 'gaveho'
  where p.producer is null
    and exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'gaveho_social_posts'
        and column_name = 'metadata'
    )
    and p.metadata->>'series' = 'paquete-diario';

  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public'
      and table_name = 'gaveho_content_log'
  ) then
    update public.gaveho_social_posts p
    set producer = 'gaveho'
    where p.producer is null
      and p.published_permalink is not null
      and exists (
        select 1
        from public.gaveho_content_log c
        where c.instagram_url is not null
          and btrim(c.instagram_url) <> ''
          and lower(
                regexp_replace(
                  regexp_replace(
                    split_part(split_part(btrim(p.published_permalink), '#', 1), '?', 1),
                    '^https?://(www\.)?',
                    '',
                    'i'
                  ),
                  '/+$',
                  ''
                )
              )
            =
              lower(
                regexp_replace(
                  regexp_replace(
                    split_part(split_part(btrim(c.instagram_url), '#', 1), '?', 1),
                    '^https?://(www\.)?',
                    '',
                    'i'
                  ),
                  '/+$',
                  ''
                )
              )
      );
  end if;
end $$;
