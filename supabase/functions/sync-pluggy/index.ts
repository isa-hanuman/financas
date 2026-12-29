// Sincroniza as contas pela API da Pluggy. Ações: { "acao": "sync" } (padrão) ou { "acao": "reclassificar" }.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { classificarTodas } from './classify.js';

const env = (k: string) => Deno.env.get(k) ?? '';
const OWNER = env('OWNER_USER_ID');
const API = 'https://api.pluggy.ai';
const CORS = {
  'Access-Control-Allow-Origin': env('APP_ORIGIN') || 'https://isa-hanuman.github.io',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });

function ok<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

async function autorizado(req: Request) {
  const segredo = (await db.from('cron_token').select('token').maybeSingle()).data?.token;
  if (segredo && req.headers.get('x-cron-secret') === segredo) return true;
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer /i, '');
  const { data } = await db.auth.getUser(token);
  return !!OWNER && data.user?.id === OWNER;
}

async function pluggy(path: string, key: string) {
  const r = await fetch(API + path, { headers: { 'X-API-KEY': key } });
  if (!r.ok) throw new Error(`Pluggy ${r.status} em ${path.split('?')[0]}`);
  return r.json();
}

function diaLocal(iso: string) {
  if (/T00:00:00(\.000)?Z$/.test(iso) || iso.length === 10) return iso.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(iso));
}

// deno-lint-ignore no-explicit-any
function paraLinha(t: any, accountId: string, cartao: boolean) {
  // No cartão, compra vem positiva e pagamento negativo; vale o sinal, não o "type".
  const saida = cartao ? (t.amountInAccountCurrency ?? t.amount) > 0 : t.type === 'DEBIT';
  const outro = saida ? t.paymentData?.receiver : t.paymentData?.payer;
  const valor = Math.abs(t.amountInAccountCurrency ?? t.amount);
  return {
    user_id: OWNER,
    pluggy_tx_id: t.id,
    account_id: accountId,
    data: diaLocal(t.date),
    valor: saida ? -valor : valor,
    descricao_original: t.descriptionRaw || t.description || '',
    tipo_pagamento: t.paymentData?.paymentMethod ?? t.operationType ?? null,
    contraparte_nome: outro?.name ?? t.merchant?.name ?? null,
    contraparte_doc: outro?.documentNumber?.value ?? t.merchant?.cnpj ?? null,
    pendente: t.status === 'PENDING',
  };
}

async function todas(tabela: string) {
  const linhas = [];
  for (let de = 0; ; de += 1000) {
    const parte = ok(await db.from(tabela).select('*').eq('user_id', OWNER).order('id').range(de, de + 999))!;
    linhas.push(...parte);
    if (parte.length < 1000) return linhas;
  }
}

async function reclassificar() {
  const [txs, regras, contas, cfg] = await Promise.all([
    todas('transactions'),
    todas('rules'),
    todas('accounts'),
    db.from('settings').select('*').eq('user_id', OWNER).maybeSingle().then(ok),
  ]);
  const antes = txs.map((t) => ({ ...t, valor: Number(t.valor) }));
  const depois = classificarTodas(antes, regras, { ...cfg, cartoes: contas.filter((c) => c.tipo === 'CREDIT').map((c) => c.id) });
  const campos = ['nome_final', 'categoria', 'grupo', 'eh_transferencia_propria', 'par_transferencia_id'];
  const mudou = depois.filter((t, i) => campos.some((c) => t[c] !== antes[i][c]));
  for (let i = 0; i < mudou.length; i += 500) ok(await db.from('transactions').upsert(mudou.slice(i, i + 500)));
  return mudou.length;
}

async function sincronizarItem(itemId: string, apelido: string, key: string) {
  const item = await pluggy(`/items/${itemId}`, key);
  const precisaReconectar = ['LOGIN_ERROR', 'WAITING_USER_INPUT'].includes(item.status) ||
    /USER_AUTHORIZATION_(REVOKED|NOT_GRANTED)|ACCOUNT_|INVALID_CREDENTIALS/.test(item.executionStatus ?? '');

  const ultimo = ok(await db.from('sync_log').select('quando').eq('user_id', OWNER).eq('item_id', itemId)
    .eq('status', 'ok').order('quando', { ascending: false }).limit(1));
  const desde = ultimo?.[0] ? new Date(Date.parse(ultimo[0].quando) - 7 * 864e5).toISOString().slice(0, 10) : '';

  let novas = 0;
  const { results: contas } = await pluggy(`/accounts?itemId=${itemId}`, key);
  for (const c of contas) {
    const cartao = c.type === 'CREDIT';
    const conta = ok(await db.from('accounts').upsert({
      user_id: OWNER, pluggy_account_id: c.id, item_id: itemId,
      banco: apelido.split(' ')[0], apelido: cartao ? `${apelido} cartão` : apelido, tipo: cartao ? 'CREDIT' : 'BANK', numero: c.number, saldo: c.balance, saldo_em: new Date().toISOString(),
    }, { onConflict: 'pluggy_account_id' }).select('id').single())!;

    // O cartão é lido inteiro, porque compras pendentes antigas ainda mudam.
    let query = `?accountId=${c.id}` + (desde && !cartao ? `&dateFrom=${desde}` : '');
    const vistas = new Set<string>();
    while (query) {
      const pagina = await pluggy(`/v2/transactions${query}`, key);
      // deno-lint-ignore no-explicit-any
      const linhas = pagina.results.filter((t: any) => cartao || t.status !== 'PENDING').map((t: any) => paraLinha(t, conta.id, cartao));
      for (const l of linhas) vistas.add(l.pluggy_tx_id);
      if (linhas.length) {
        // Em lotes de 100 para o endereço da consulta não ficar grande demais.
        for (let i = 0; i < linhas.length; i += 100) {
          const lote = linhas.slice(i, i + 100);
          const ja = ok(await db.from('transactions').select('pluggy_tx_id')
            .in('pluggy_tx_id', lote.map((l: { pluggy_tx_id: string }) => l.pluggy_tx_id)))!;
          novas += lote.length - ja.length;
          // Só os campos do banco vão no upsert: nome, categoria e edições ficam como estão.
          ok(await db.from('transactions').upsert(lote, { onConflict: 'pluggy_tx_id' }));
        }
      }
      query = pagina.next ?? '';
    }
    if (cartao) {
      // Compra pendente que sumiu (cancelada ou trocada pela definitiva) é apagada, para não contar em dobro.
      const pendentes = ok(await db.from('transactions').select('id,pluggy_tx_id').eq('account_id', conta.id).eq('pendente', true))!;
      const sumiram = pendentes.filter((p: { pluggy_tx_id: string }) => !vistas.has(p.pluggy_tx_id)).map((p: { id: string }) => p.id);
      for (let i = 0; i < sumiram.length; i += 100) ok(await db.from('transactions').delete().in('id', sumiram.slice(i, i + 100)));
    }
  }
  return { novas, status: precisaReconectar ? 'reconectar' : 'ok', erro: precisaReconectar ? item.executionStatus ?? item.status : null };
}

async function sincronizar() {
  const auth = await fetch(`${API}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: env('PLUGGY_CLIENT_ID'), clientSecret: env('PLUGGY_CLIENT_SECRET') }),
  });
  if (!auth.ok) throw new Error(`Pluggy recusou as credenciais (${auth.status})`);
  const { apiKey } = await auth.json();

  // PLUGGY_ITEMS = "itemId=Inter MEI,itemId=Inter pessoal,itemId=Nubank"
  const itens = env('PLUGGY_ITEMS').split(',').map((s) => s.trim()).filter(Boolean);
  const resultado = [];
  for (const entrada of itens) {
    const [itemId, apelido = 'Banco'] = entrada.split('=').map((s) => s.trim());
    let r: { novas: number; status: string; erro: string | null };
    try {
      r = await sincronizarItem(itemId, apelido, apiKey);
    } catch (e) {
      r = { novas: 0, status: 'erro', erro: (e as Error).message };
    }
    ok(await db.from('sync_log').insert({ user_id: OWNER, item_id: itemId, apelido, ...r }));
    resultado.push({ apelido, ...r });
  }
  return resultado;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    if (!(await autorizado(req))) return json({ erro: 'não autorizado' }, 401);
    const { acao = 'sync' } = await req.json().catch(() => ({}));
    const bancos = acao === 'reclassificar' ? [] : await sincronizar();
    const reclassificadas = await reclassificar();
    return json({ bancos, reclassificadas });
  } catch (e) {
    console.error(e);
    return json({ erro: (e as Error).message }, 500);
  }
});
