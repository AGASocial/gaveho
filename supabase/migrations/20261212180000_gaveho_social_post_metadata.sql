-- Rich post metadata for agent producers (topic, style, script, …).
-- Additive only. Apply before deploy so agent write/read and Rendimiento can use the column.
-- App code tolerates a missing column/RPC (reads fall back; writes with metadata return 503).

alter table public.gaveho_social_posts
  add column if not exists metadata jsonb;

comment on column public.gaveho_social_posts.metadata is
  'Optional JSON object of agent/producer metadata (topic, category, style, script, tags, …). Max ~64 KiB text; app validates ≤32 KiB on write.';

-- Null or a JSON object; size-bounded as defense in depth (app caps serialized UTF-8 at 32 KiB).
do $$
begin
  alter table public.gaveho_social_posts
    add constraint gaveho_social_posts_metadata_object_check
    check (
      metadata is null
      or (
        jsonb_typeof(metadata) = 'object'
        and octet_length(metadata::text) <= 65536
      )
    );
exception
  when duplicate_object then null;
end $$;

-- Atomic shallow merge / replace of post.metadata (service_role only).
-- replace=false: coalesce(metadata,'{}') || patch, then delete top-level keys whose patch value is JSON null
--   (nested nulls inside non-null values are preserved — not jsonb_strip_nulls).
-- replace=true: patch with top-level null-valued keys dropped replaces metadata entirely.
-- Returns the resulting metadata, or null when the post row does not exist.
-- Does not change status; updated_at is refreshed by the existing BEFORE UPDATE trigger.
create or replace function public.gaveho_patch_social_post_metadata(
  p_post_id uuid,
  p_patch jsonb,
  p_replace boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result jsonb;
  k text;
  updated integer;
begin
  if p_post_id is null then
    return null;
  end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'p_patch must be a jsonb object' using errcode = '22023';
  end if;

  if coalesce(p_replace, false) then
    result := p_patch;
  else
    select coalesce(metadata, '{}'::jsonb) || p_patch
      into result
      from public.gaveho_social_posts
     where id = p_post_id
       for update;
    if not found then
      return null;
    end if;
  end if;

  -- Top-level keys set to JSON null in the patch are deleted (nested nulls kept).
  for k in
    select t.key from jsonb_each(p_patch) as t(key, value) where t.value = 'null'::jsonb
  loop
    result := result - k;
  end loop;

  -- App contract: merged/replaced result must be ≤ 32 KiB (CHECK allows ≤ 64 KiB as defense in depth).
  -- Raise before UPDATE so oversized merges never persist. Message is matched by the app → 422.
  if result is not null and octet_length(result::text) > 32768 then
    raise exception 'gaveho_metadata_too_large: metadata exceeds 32 KiB after merge (max 32768 bytes)'
      using errcode = '22023';
  end if;

  update public.gaveho_social_posts
  set metadata = result
  where id = p_post_id;
  get diagnostics updated = row_count;
  if updated = 0 then
    return null;
  end if;
  return result;
end;
$$;

revoke all on function public.gaveho_patch_social_post_metadata(uuid, jsonb, boolean)
  from public, anon, authenticated;
grant execute on function public.gaveho_patch_social_post_metadata(uuid, jsonb, boolean)
  to service_role;
