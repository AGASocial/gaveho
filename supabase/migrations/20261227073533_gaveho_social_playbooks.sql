-- Live creative playbook per social account (single source of truth for content bots).
-- Additive and idempotent. RLS enabled with NO policies: only the service role (server) can read/write.
-- The upsert RPC is SECURITY DEFINER with an empty search_path and is executable only by service_role.

create table if not exists public.gaveho_social_playbooks (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null unique references public.gaveho_social_accounts(id) on delete cascade,
  prompt_markdown text not null,
  version integer not null default 1,
  source_stats jsonb null,
  change_summary text null,
  updated_by text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.gaveho_social_playbook_history (
  id uuid primary key default gen_random_uuid(),
  playbook_id uuid not null references public.gaveho_social_playbooks(id) on delete cascade,
  account_id uuid not null references public.gaveho_social_accounts(id) on delete cascade,
  version integer not null,
  prompt_markdown text not null,
  source_stats jsonb null,
  change_summary text null,
  updated_by text null,
  created_at timestamptz not null default now()
);

alter table public.gaveho_social_playbooks enable row level security;
alter table public.gaveho_social_playbook_history enable row level security;
revoke all on table public.gaveho_social_playbooks from anon, authenticated;
revoke all on table public.gaveho_social_playbook_history from anon, authenticated;

create index if not exists idx_gaveho_social_playbook_history_account_version
  on public.gaveho_social_playbook_history (account_id, version desc);

do $$
begin
  alter table public.gaveho_social_playbook_history
    add constraint gaveho_social_playbook_history_playbook_version_key
    unique (playbook_id, version);
exception
  when duplicate_object then null;
  when duplicate_table then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbooks
    add constraint gaveho_social_playbooks_prompt_nonempty_check
    check (char_length(btrim(prompt_markdown)) > 0);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbooks
    add constraint gaveho_social_playbooks_prompt_octet_check
    check (octet_length(prompt_markdown) <= 65536);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbooks
    add constraint gaveho_social_playbooks_version_check
    check (version >= 1);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbooks
    add constraint gaveho_social_playbooks_source_stats_object_check
    check (
      source_stats is null
      or (
        jsonb_typeof(source_stats) = 'object'
        and octet_length(source_stats::text) <= 32768
      )
    );
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbooks
    add constraint gaveho_social_playbooks_change_summary_len_check
    check (change_summary is null or char_length(change_summary) <= 500);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbooks
    add constraint gaveho_social_playbooks_updated_by_len_check
    check (updated_by is null or char_length(updated_by) <= 64);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbook_history
    add constraint gaveho_social_playbook_history_prompt_nonempty_check
    check (char_length(btrim(prompt_markdown)) > 0);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbook_history
    add constraint gaveho_social_playbook_history_prompt_octet_check
    check (octet_length(prompt_markdown) <= 65536);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbook_history
    add constraint gaveho_social_playbook_history_version_check
    check (version >= 1);
exception
  when duplicate_object then null;
end $$;

do $$
begin
  alter table public.gaveho_social_playbook_history
    add constraint gaveho_social_playbook_history_source_stats_object_check
    check (
      source_stats is null
      or (
        jsonb_typeof(source_stats) = 'object'
        and octet_length(source_stats::text) <= 32768
      )
    );
exception
  when duplicate_object then null;
end $$;

comment on table public.gaveho_social_playbooks is
  'One live creative playbook (prompt markdown) per social account. Writes go through gaveho_upsert_social_playbook.';

comment on table public.gaveho_social_playbook_history is
  'Immutable snapshots of each playbook version.';

-- Atomic upsert: insert v1 or lock the row, increment version, snapshot into history.
create or replace function public.gaveho_upsert_social_playbook(
  p_account_id uuid,
  p_prompt_markdown text,
  p_source_stats jsonb,
  p_change_summary text,
  p_updated_by text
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
begin
  if p_account_id is null then
    raise exception 'account_id is required' using errcode = '22023';
  end if;

  v_prompt := p_prompt_markdown;
  if v_prompt is null or char_length(btrim(v_prompt)) = 0 then
    raise exception 'prompt_markdown must be non-empty' using errcode = '22023';
  end if;
  if octet_length(v_prompt) > 65536 then
    raise exception 'prompt_markdown exceeds 64 KiB' using errcode = '22023';
  end if;
  if p_source_stats is not null and (
    jsonb_typeof(p_source_stats) <> 'object'
    or octet_length(p_source_stats::text) > 32768
  ) then
    raise exception 'source_stats must be a JSON object ≤ 32 KiB' using errcode = '22023';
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
    update public.gaveho_social_playbooks
    set
      prompt_markdown = v_prompt,
      version = v_row.version + 1,
      source_stats = p_source_stats,
      change_summary = p_change_summary,
      updated_by = p_updated_by,
      updated_at = pg_catalog.now()
    where id = v_row.id
    returning * into v_row;
  else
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
      p_source_stats,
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

revoke all on function public.gaveho_upsert_social_playbook(uuid, text, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.gaveho_upsert_social_playbook(uuid, text, jsonb, text, text) to service_role;

-- Seed v1 for @gaveho_ai only when that account exists and no playbook is stored yet.
insert into public.gaveho_social_playbooks (
  account_id,
  prompt_markdown,
  version,
  source_stats,
  change_summary,
  updated_by
)
select
  a.id,
  $playbook$# Playbook vivo — @gaveho_ai (Instagram) / @gaveho.ai (TikTok) — v1

## Voz y cuenta
- Español natural, cercano y venezolano, primera persona como Gabriel, directo al grano.
- Cero tono corporativo, robótico ni de enciclopedia.
- No inventes anécdotas personales de Gabriel ni datos no verificados.

## Qué está ganando hoy (datos reales de Rendimiento, corte 26-dic-2026)
- Nostalgia tangible de los 80 y 90 + "cómo funcionaba" es el formato #1 en vistas y retención:
  - Lentes 3D rojo y azul: 1,293 vistas, 14.9 s de tiempo promedio visto.
  - Cómo repetíamos una canción en los 90 (cassette): 1,156 vistas, 61 likes, 13.4 s.
  - Teléfono de casa en los 90: 629 vistas, 20.0 s.
- Cine grande y videojuegos clásicos con gancho curioso también funcionan muy bien: secuela de Spaceballs 1,286 vistas; "Dunesday" (Avengers y Dune) 995 vistas; tráiler live action de Zelda 420 vistas.
- Regla de oro de retención: todos los reels que pasan de 600 vistas tienen entre 11.4 s y 20.0 s de tiempo promedio visto; los que caen a 5–8 s se estancan en 100–150 vistas.

## Qué evitar hoy
- Noticias puras o corporativas de lanzamientos de IA sin giro humano, cómico o nostálgico: agentes de OpenAI y la boda virtual 23 vistas / 5.3 s; Antigravity 108 vistas; Claude código por voz 109 vistas.
- Si tocas IA, conéctala con un ángulo cotidiano, cómico o nostálgico.

## Estructura ganadora (30–45 s, ~85–105 palabras, 6–8 escenas)
1. Gancho en 0–2 s: pregunta intrigante, recuerdo tangible ("¿Te acuerdas de…?") o "¿Y si…?". El dato o la imagen gancho debe golpear antes del segundo 2.
2. Desarrollo en 4–5 pasos simples: analogías cotidianas, datos concretos verificados y un momento "ajá".
3. Cierre: pregunta fácil de responder (sí/no o elección rápida) + "Cuéntame en los comentarios 👇".

## Caption
- Primera persona como Gabriel, 3–4 párrafos cortos, menos de 2,200 caracteres.
- 8–10 hashtags, siempre #gavehoai y #GAVEHO; en TikTok incluye además #fyp #parati #fypシ.

## Experimentos activos de la semana
- Comparar ganchos de recuerdo tangible ("¿Te acuerdas de…?") vs "¿Y si…?", midiendo la retención promedio (avg_watch_time_ms). Registra en generation_context cuál usaste.
- Probar un ritmo de ~2.5–2.9 palabras por segundo con la voz Daniel (ElevenLabs, voice_id mAzgmxqK7kiysmDNW3vx, modelo eleven_v4). Registra words_per_sec en generation_context.$playbook$,
  1,
  null,
  'Versión inicial basada en estadísticas de Rendimiento al 26-dic-2026',
  'seed'
from public.gaveho_social_accounts a
where a.id = '0207eaca-8e6f-4629-9fd9-193441f2e439'
on conflict (account_id) do nothing;

insert into public.gaveho_social_playbook_history (
  playbook_id,
  account_id,
  version,
  prompt_markdown,
  source_stats,
  change_summary,
  updated_by
)
select
  p.id,
  p.account_id,
  1,
  p.prompt_markdown,
  p.source_stats,
  p.change_summary,
  p.updated_by
from public.gaveho_social_playbooks p
where p.account_id = '0207eaca-8e6f-4629-9fd9-193441f2e439'
  and p.version = 1
  and not exists (
    select 1
    from public.gaveho_social_playbook_history h
    where h.playbook_id = p.id
      and h.version = 1
  );
