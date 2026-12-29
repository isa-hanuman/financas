-- Data até a qual cada "entra e sai" já está acertado: { "Repasse: Vó": "2026-12-29" }
alter table public.settings add column if not exists acertos jsonb not null default '{}';
