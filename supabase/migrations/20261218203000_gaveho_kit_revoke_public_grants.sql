revoke all on table public.gaveho_kit_leads from anon, authenticated;
revoke all on table public.gaveho_kit_orders from anon, authenticated;
insert into storage.buckets (id, name, public) values ('gaveho-kit', 'gaveho-kit', false) on conflict (id) do update set public = false;
