-- Vínculo entre un chat de Telegram y una cuenta. Solo la API accede a estas tablas.
create table if not exists public.telegram_links (
  chat_id bigint primary key,
  user_id uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists idx_telegram_links_user on public.telegram_links (user_id);
create table if not exists public.telegram_codes (
  code text primary key,
  user_id uuid not null references public.users(id) on delete cascade,
  expires_at timestamptz not null
);
-- Telegram puede reenviar un mismo mensaje: se anota para no registrar dos veces un gasto.
create table if not exists public.telegram_updates (
  update_id bigint primary key,
  created_at timestamptz not null default now()
);
alter table public.telegram_links enable row level security;
alter table public.telegram_codes enable row level security;
alter table public.telegram_updates enable row level security;
