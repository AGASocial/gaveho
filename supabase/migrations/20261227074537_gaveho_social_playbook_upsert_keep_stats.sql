-- Follow-up to 20261227073533_gaveho_social_playbooks (already applied in production).
-- Do not edit the original migration. This one is additive and idempotent.
--
-- Changes:
--   * PUT omit source_stats keeps the stored value (p_keep_source_stats); explicit null clears.
--   * Prompt octet checks and RPC aligned to 51200 bytes (API cap).
--   * source_stats DB backstop raised to 64 KiB so JSON.stringify payloads ≤ 32 KiB cannot fail
--     octet_length(jsonb::text) after Postgres inserts spaces.
--   * New RPC signature granted only to service_role.

-- Prompt: API caps at 51200 bytes; previous DB cap was 65536.
alter table public.gaveho_social_playbooks
  drop constraint if exists gaveho_social_playbooks_prompt_octet_check;
alter table public.gaveho_social_playbooks
  add constraint gaveho_social_playbooks_prompt_octet_check
  check (octet_length(prompt_markdown) <= 51200);

alter table public.gaveho_social_playbook_history
  drop constraint if exists gaveho_social_playbook_history_prompt_octet_check;
alter table public.gaveho_social_playbook_history
  add constraint gaveho_social_playbook_history_prompt_octet_check
  check (octet_length(prompt_markdown) <= 51200);

-- source_stats: API still caps JSON.stringify at 32 KiB; DB backstop is 64 KiB.
alter table public.gaveho_social_playbooks
  drop constraint if exists gaveho_social_playbooks_source_stats_object_check;
alter table public.gaveho_social_playbooks
  add constraint gaveho_social_playbooks_source_stats_object_check
  check (
    source_stats is null
    or (
      jsonb_typeof(source_stats) = 'object'
      and octet_length(source_stats::text) <= 65536
    )
  );

alter table public.gaveho_social_playbook_history
  drop constraint if exists gaveho_social_playbook_history_source_stats_object_check;
alter table public.gaveho_social_playbook_history
  add constraint gaveho_social_playbook_history_source_stats_object_check
  check (
    source_stats is null
    or (
      jsonb_typeof(source_stats) = 'object'
      and octet_length(source_stats::text) <= 65536
    )
  );

-- Replace the 5-arg upsert. Overloads with the same name would confuse PostgREST (PGRST203).
drop function if exists public.gaveho_upsert_social_playbook(uuid, text, jsonb, text, text);

create or replace function public.gaveho_upsert_social_playbook(
  p_account_id uuid,
  p_prompt_markdown text,
  p_source_stats jsonb,
  p_change_summary text,
  p_updated_by text,
  p_keep_source_stats boolean default false
)
returns public.gaveho_social_playbooks
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_row public.gaveho_social_playbooks%rowtype;
  v_prompt text;
  v_keep boolean;
  v_stats jsonb;
begin
  if p_account_id is null then
    raise exception 'account_id is required' using errcode = '22023';
  end if;

  v_prompt := p_prompt_markdown;
  if v_prompt is null or char_length(btrim(v_prompt)) = 0 then
    raise exception 'prompt_markdown must be non-empty' using errcode = '22023';
  end if;
  if octet_length(v_prompt) > 51200 then
    raise exception 'prompt_markdown exceeds 51200 bytes' using errcode = '22023';
  end if;

  v_keep := coalesce(p_keep_source_stats, false);
  if not v_keep and p_source_stats is not null and (
    jsonb_typeof(p_source_stats) <> 'object'
    or octet_length(p_source_stats::text) > 65536
  ) then
    raise exception 'source_stats must be a JSON object ≤ 64 KiB' using errcode = '22023';
  end if;
  if p_change_summary is not null and char_length(p_change_summary) > 500 then
    raise exception 'change_summary exceeds 500 characters' using errcode = '22023';
  end if;
  if p_updated_by is not null and char_length(p_updated_by) > 64 then
    raise exception 'updated_by exceeds 64 characters' using errcode = '22023';
  end if;

  -- Serialize concurrent updates for the same account so versions are never lost or duplicated.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('gaveho_social_playbooks:' || p_account_id::text, 0)
  );

  select *
    into v_row
  from public.gaveho_social_playbooks
  where account_id = p_account_id
  for update;

  if found then
    -- Keep is resolved under the row lock so omitted source_stats cannot race a concurrent write.
    v_stats := case when v_keep then v_row.source_stats else p_source_stats end;
    update public.gaveho_social_playbooks
    set
      prompt_markdown = v_prompt,
      version = v_row.version + 1,
      source_stats = v_stats,
      change_summary = p_change_summary,
      updated_by = p_updated_by,
      updated_at = pg_catalog.now()
    where id = v_row.id
    returning * into v_row;
  else
    v_stats := case when v_keep then null else p_source_stats end;
    insert into public.gaveho_social_playbooks (
      account_id,
      prompt_markdown,
      version,
      source_stats,
      change_summary,
      updated_by
    ) values (
      p_account_id,
      v_prompt,
      1,
      v_stats,
      p_change_summary,
      p_updated_by
    )
    returning * into v_row;
  end if;

  insert into public.gaveho_social_playbook_history (
    playbook_id,
    account_id,
    version,
    prompt_markdown,
    source_stats,
    change_summary,
    updated_by
  ) values (
    v_row.id,
    v_row.account_id,
    v_row.version,
    v_row.prompt_markdown,
    v_row.source_stats,
    v_row.change_summary,
    v_row.updated_by
  );

  return v_row;
end;
$$;

revoke all on function public.gaveho_upsert_social_playbook(uuid, text, jsonb, text, text, boolean) from public, anon, authenticated;
grant execute on function public.gaveho_upsert_social_playbook(uuid, text, jsonb, text, text, boolean) to service_role;
