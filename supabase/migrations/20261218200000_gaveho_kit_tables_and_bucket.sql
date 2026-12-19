create table if not exists public.gaveho_kit_leads (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(btrim(email))),
  source text not null default 'kit_landing',
  consent boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.gaveho_kit_leads enable row level security;

create table if not exists public.gaveho_kit_orders (
  id uuid primary key default gen_random_uuid(),
  stripe_session_id text unique not null,
  stripe_payment_intent_id text,
  email text not null,
  amount_cents integer not null,
  currency text not null default 'usd',
  status text not null default 'paid',
  download_token text unique not null,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists gaveho_kit_orders_email_lower_idx
  on public.gaveho_kit_orders (lower(email));

alter table public.gaveho_kit_orders enable row level security;

insert into storage.buckets (id, name, public)
values ('gaveho-kit', 'gaveho-kit', false)
on conflict (id) do nothing;
