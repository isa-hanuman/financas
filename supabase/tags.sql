-- Tags livres nas transações e nas regras (uma regra passa as tags dela para todas as transações do mesmo nome).
alter table public.transactions add column if not exists tags text[] not null default '{}';
alter table public.rules add column if not exists tags text[] not null default '{}';
