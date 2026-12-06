-- Run this in Supabase SQL Editor.
-- The service_role key is server-only; never expose it in browser code.

create table if not exists public.whatsapp_qr_sessions (
  id uuid primary key default gen_random_uuid(),
  user_name text not null,
  session_token text not null unique,
  status text not null default 'pending'
    check (status in ('pending', 'linked', 'expired', 'failed')),
  linked_jid text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  linked_at timestamptz
);

create index if not exists whatsapp_qr_sessions_user_status_idx
  on public.whatsapp_qr_sessions (user_name, status);

create index if not exists whatsapp_qr_sessions_expiry_idx
  on public.whatsapp_qr_sessions (expires_at);

alter table public.whatsapp_qr_sessions enable row level security;

-- Do not create anon/authenticated policies for this table.
-- Server access uses the Supabase service_role key, stored only in Render env vars.
