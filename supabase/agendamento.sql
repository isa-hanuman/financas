-- Atualização diária às 6h de Brasília (9h UTC). A chave é criada aqui e nunca sai do banco.
create extension if not exists pg_cron;
create extension if not exists pg_net;
create table if not exists public.cron_token (id int primary key default 1 check (id = 1), token text not null default gen_random_uuid()::text || gen_random_uuid()::text);
alter table public.cron_token enable row level security;
revoke all on public.cron_token from anon, authenticated;
grant select on public.cron_token to service_role;
insert into public.cron_token default values on conflict do nothing;
select cron.schedule('sync-diario', '0 9 * * *', $$
  select net.http_post(
    url := 'https://piobxjcsavxqdjfsylwt.supabase.co/functions/v1/sync-pluggy',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select token from public.cron_token)),
    body := '{}'::jsonb, timeout_milliseconds := 140000)
$$);
