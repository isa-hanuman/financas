// Regras de classificação (seção 6 do plano). Funções puras: usadas pela Edge Function e pelos testes.

export const NAO_ID = 'Não identificado';
export const CONTAS = 'Contas e impostos';

export function normalizar(s) {
  return String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
}

const soDigitos = (s) => String(s ?? '').replace(/\D/g, '');

// Padrão: texto simples (começo de palavra, sem diferenciar maiúscula/acento) ou /regex/.
export function casa(padrao, texto) {
  const p = String(padrao ?? '').trim();
  if (!p) return false;
  if (p.length > 2 && p.startsWith('/') && p.endsWith('/')) {
    try { return new RegExp(normalizar(p.slice(1, -1)), 'i').test(texto); } catch { return false; }
  }
  const lit = normalizar(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^A-Z0-9])' + lit).test(texto);
}

export function nomeLimpo(s) {
  const limpo = String(s ?? '')
    .replace(/^(pix|transferência|compra|pagamento)( (enviad[oa]|recebid[oa]|no débito|efetuad[oa]))?( pelo pix)?\s*[-:|]?\s*/i, '')
    .replace(/^(MP|PAYGO|PGZ|IFD|PAG|EC)\s?\*\s*/i, '')
    .replace(/\s+/g, ' ').trim();
  const base = limpo || String(s ?? '').trim();
  if (base !== base.toUpperCase()) return base;
  return base.toLowerCase().replace(/(^|\s)(\p{L})/gu, (_, a, b) => a + b.toUpperCase())
    .replace(/ (De|Da|Do|Das|Dos|E) /g, (m) => m.toLowerCase());
}

export function acharRegra(tx, regras) {
  const textos = [tx.contraparte_nome, tx.descricao_original].map(normalizar).filter(Boolean);
  return [...regras]
    .sort((a, b) => (b.prioridade ?? 0) - (a.prioridade ?? 0) || b.padrao.length - a.padrao.length)
    .find((r) => textos.some((t) => casa(r.padrao, t)));
}

const PALAVRAS_DE_EMPRESA = /\b(LTDA|LIMITADA|EIRELI|MEI|ME|EPP|SA|S\/A|SUPERMERCADOS?|MERCADOS?|MERCADINHO|PADARIA|PANIFICADORA|RESTAURANTE|LANCHONETE|POSTO|LOJAS?|COMERCIO|SERVICOS?|DISTRIBUIDORA|EMPORIO|FARMACIA|DROGARIA|PAGAMENTOS|BANCO|ASSOCIACAO|INSTITUTO|IGREJA)\b/;

export function ehPix(tx) {
  return /PIX/.test(normalizar(tx.tipo_pagamento)) || /\bPIX\b/.test(normalizar(tx.descricao_original));
}

export function ehPessoa(tx) {
  const doc = soDigitos(tx.contraparte_doc);
  if (doc.length === 14) return false;
  if (doc.length === 11) return true;
  const nome = normalizar(nomeLimpo(tx.contraparte_nome || tx.descricao_original));
  const palavras = nome.split(' ').filter(Boolean);
  return palavras.length >= 2 && palavras.length <= 7 && !/[0-9*]/.test(nome) && !PALAVRAS_DE_EMPRESA.test(nome);
}

export function valorQuebrado(valor) {
  const centavos = Math.round(Math.abs(valor) * 100);
  return valor < 0 && centavos % 500 !== 0;
}

const APLICACAO = /(APLICACAO|RESGATE)\b.*\b(RDB|CDB|CAIXINHA|POUPANCA|PORQUINHO)|DINHEIRO (GUARDADO|RESGATADO|RETIRADO)|\b(APLICACAO|RESGATE) (RDB|CDB)/;

export function ehMovimentoProprio(tx, cfg = {}) {
  if (APLICACAO.test(normalizar(tx.descricao_original))) return true;
  const doc = soDigitos(tx.contraparte_doc);
  if (doc && (cfg.meus_documentos ?? []).map(soDigitos).includes(doc)) return true;
  const nome = normalizar(tx.contraparte_nome);
  return !!nome && (cfg.meus_nomes ?? []).map(normalizar).includes(nome);
}

const dia = (d) => Math.round(Date.parse(d + 'T00:00:00Z') / 864e5);

// Par: saída numa conta + entrada de mesmo valor em outra conta, no mesmo dia ou no seguinte.
export function acharPares(txs) {
  const entradas = new Map();
  for (const t of txs) if (t.valor > 0) {
    const k = Math.round(t.valor * 100);
    if (!entradas.has(k)) entradas.set(k, []);
    entradas.get(k).push(t);
  }
  const pares = new Map();
  const saidas = txs.filter((t) => t.valor < 0).sort((a, b) => a.data.localeCompare(b.data));
  for (const folga of [0, 1]) for (const s of saidas) {
    if (pares.has(s.id)) continue;
    const e = (entradas.get(Math.round(-s.valor * 100)) ?? []).find(
      (x) => !pares.has(x.id) && x.account_id !== s.account_id && dia(x.data) - dia(s.data) === folga);
    if (e) { pares.set(s.id, e.id); pares.set(e.id, s.id); }
  }
  return pares;
}

export function classificar(tx, regras, cfg = {}) {
  const regra = acharRegra(tx, regras);
  const base = tx.contraparte_nome || tx.descricao_original;
  const nome_final = regra?.nome_final || nomeLimpo(base);
  const categoria = regra?.categoria || NAO_ID;
  let grupo;
  if (tx.valor > 0) grupo = 'entrada';
  else if (regra) grupo = categoria === CONTAS ? 'contas' : 'compras';
  else if (ehPix(tx) && ehPessoa(tx)) grupo = Math.abs(tx.valor) < (cfg.corte_pix ?? 100) ? 'pix_pequeno' : 'fora_curva';
  else grupo = 'compras';
  return { nome_final, categoria, grupo };
}

const PAGAMENTO_NO_CARTAO = /PAGAMENTO|PGTO/;
const FATURA_NA_CONTA = /FATURA|CARTAO DE CREDITO/;
const textoDe = (t) => normalizar(`${t.descricao_original} ${t.tipo_pagamento ?? ''}`);

// Fatura: o pagamento no cartão é sempre interno. A saída na conta só é interna se o cartão pago
// está conectado (há um pagamento de mesmo valor em até 5 dias); senão ela continua sendo gasto.
export function acharFaturas(txs, cartoes) {
  const noCartao = txs.filter((t) => cartoes.has(t.account_id) && t.valor > 0 && PAGAMENTO_NO_CARTAO.test(textoDe(t)));
  const internas = new Set(noCartao.map((t) => t.id));
  const pares = new Map();
  for (const s of txs) {
    if (cartoes.has(s.account_id) || s.valor >= 0 || !FATURA_NA_CONTA.test(textoDe(s))) continue;
    const p = noCartao.find((x) => !pares.has(x.id) && Math.round(x.valor * 100) === Math.round(-s.valor * 100) && Math.abs(dia(x.data) - dia(s.data)) <= 5);
    if (p) { pares.set(p.id, s.id); pares.set(s.id, p.id); internas.add(s.id); }
  }
  return { internas, pares };
}

// Reclassifica tudo. O que foi editado à mão nunca é sobrescrito.
export function classificarTodas(txs, regras, cfg = {}) {
  const livres = txs.filter((t) => !t.editado_por_mim);
  const cartoes = new Set(cfg.cartoes ?? []);
  const fatura = acharFaturas(livres, cartoes);
  // Compra no cartão nunca forma par com entrada em conta.
  const pares = acharPares(livres.filter((t) => !cartoes.has(t.account_id) && !fatura.pares.has(t.id)));
  for (const [a, b] of fatura.pares) pares.set(a, b);
  return txs.map((t) => {
    if (t.editado_por_mim) return t;
    const interna = pares.has(t.id) || fatura.internas.has(t.id) || ehMovimentoProprio(t, cfg);
    const c = classificar(t, regras, cfg);
    return {
      ...t, ...c,
      grupo: interna ? 'interna' : c.grupo,
      eh_transferencia_propria: interna,
      par_transferencia_id: pares.get(t.id) ?? null,
    };
  });
}
