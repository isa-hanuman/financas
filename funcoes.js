// Orçamento, MEI/DAS, assinaturas, metas e vencimento da fatura. Funções puras, sem tela.

const centavos = (v) => Math.round(Math.abs(v) * 100);
const gasto = (t) => t.valor < 0 && !t.eh_transferencia_propria;
const DIA_MS = 864e5;
const emDias = (iso) => Math.round(Date.parse(iso + 'T00:00:00Z') / DIA_MS);
const isoDe = (ano, mesIdx, dia) => new Date(Date.UTC(ano, mesIdx, dia)).toISOString().slice(0, 10);

export function orcamentos(txs, mes, limites = {}) {
  const total = {};
  for (const t of txs) if (gasto(t) && t.data.startsWith(mes)) {
    const c = t.categoria ?? 'Não identificado';
    total[c] = (total[c] ?? 0) + centavos(t.valor);
  }
  return Object.entries(limites).filter(([, limite]) => limite > 0).map(([categoria, limite]) => {
    const usado = (total[categoria] ?? 0) / 100;
    const pct = usado / limite * 100;
    return { categoria, limite, usado, pct, status: pct > 100 ? 'estourou' : pct >= 80 ? 'perto' : 'ok' };
  }).sort((a, b) => b.pct - a.pct);
}

// Sem escolha salva, é conta do MEI a que tem "MEI" ou "Empresa(s)" no apelido.
export function contasMei(contas, escolhidas) {
  return new Set(escolhidas ?? contas.filter((c) => /\b(MEI|EMPRESAS?)\b/i.test(c.apelido)).map((c) => c.id));
}

// DAS vence dia 20; no fim de semana passa para a segunda. Feriados não são considerados.
export function vencimentoDas(mes) {
  const [a, m] = mes.split('-').map(Number);
  const semana = new Date(Date.UTC(a, m - 1, 20)).getUTCDay();
  return isoDe(a, m - 1, semana === 6 ? 22 : semana === 0 ? 21 : 20);
}

const DAS = /\bDAS\b.*(MEI|SIMPLES)|SIMPLES NACIONAL|\bDASN?-?MEI\b/i;

export function situacaoDas(txs, hoje, pagos = []) {
  const mes = hoje.slice(0, 7);
  const vence = vencimentoDas(mes);
  const pago = pagos.includes(mes) || txs.some((t) => gasto(t) && t.data.startsWith(mes) &&
    DAS.test(`${t.nome_final ?? ''} ${t.descricao_original ?? ''}`));
  return { mes, vence, pago, dias: emDias(vence) - emDias(hoje) };
}

// Assinatura: mesmo nome, uma cobrança por mês, em 2 meses seguidos ou mais, com valores parecidos (até 10%).
export function assinaturas(txs, hoje) {
  const nomes = new Map();
  for (const t of txs) if (gasto(t) && t.grupo !== 'pix_pequeno') {
    if (!nomes.has(t.nome_final)) nomes.set(t.nome_final, []);
    nomes.get(t.nome_final).push(t);
  }
  const numero = (d) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7));
  const lista = [];
  for (const [nome, ts] of nomes) {
    ts.sort((a, b) => a.data.localeCompare(b.data));
    const meses = ts.map((t) => numero(t.data));
    if (ts.length < 2 || new Set(meses).size !== ts.length) continue;
    if (meses.some((m, i) => i && m - meses[i - 1] !== 1)) continue;
    if (numero(hoje) - meses.at(-1) > 1) continue; // parou de cobrar
    const valores = ts.map((t) => centavos(t.valor));
    if (Math.max(...valores) > Math.min(...valores) * 1.1) continue;
    lista.push({ nome, valor: valores.at(-1) / 100, vezes: ts.length, dia: Number(ts.at(-1).data.slice(8)) });
  }
  return lista.sort((a, b) => b.valor - a.valor);
}

export function meta(m, hoje) {
  const falta = Math.max(0, centavos(m.alvo) - centavos(m.guardado ?? 0)) / 100;
  const pct = m.alvo > 0 ? Math.min(100, (m.guardado ?? 0) / m.alvo * 100) : 0;
  let porMes = null;
  if (m.prazo && falta) {
    const meses = (Number(m.prazo.slice(0, 4)) - Number(hoje.slice(0, 4))) * 12 + Number(m.prazo.slice(5, 7)) - Number(hoje.slice(5, 7));
    porMes = Math.ceil(falta * 100 / Math.max(1, meses)) / 100;
  }
  return { falta, pct, porMes, atrasada: !!m.prazo && falta > 0 && m.prazo < hoje };
}

// Próximo vencimento do cartão: o dia escolhido pelo dono vale mais que a data enviada pelo banco.
export function proximaFatura(cartao, dia, hoje) {
  let vence = null;
  if (dia >= 1 && dia <= 31) {
    const [a, m] = hoje.split('-').map(Number);
    const no = (mesIdx) => isoDe(a, mesIdx, Math.min(dia, new Date(Date.UTC(a, mesIdx + 1, 0)).getUTCDate()));
    vence = no(m - 1) >= hoje ? no(m - 1) : no(m);
  } else if (cartao.vencimento && cartao.vencimento.slice(0, 10) >= hoje) vence = cartao.vencimento.slice(0, 10);
  return vence && { vence, dias: emDias(vence) - emDias(hoje) };
}
