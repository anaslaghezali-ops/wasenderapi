-- À coller une fois dans Supabase > SQL Editor > Run
create table if not exists public.wa_recipients (
  phone text primary key,
  campaign text,
  contacted_at timestamptz not null default now(),
  replied_at timestamptz,
  promo_sent_at timestamptz
);
create table if not exists public.wa_optouts (
  phone text primary key,
  created_at timestamptz not null default now()
);
create table if not exists public.wa_config (
  id int primary key default 1 check (id = 1),
  reply_text text not null default '',
  stop_reply_text text not null default 'C''est noté, vous ne recevrez plus nos messages. Bonne journée !',
  active boolean not null default true,
  updated_at timestamptz not null default now()
);
insert into public.wa_config (id) values (1) on conflict do nothing;

-- Accès réservé à la fonction serveur (aucune lecture publique)
alter table public.wa_recipients enable row level security;
alter table public.wa_optouts enable row level security;
alter table public.wa_config enable row level security;
