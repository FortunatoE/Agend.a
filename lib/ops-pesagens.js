'use strict';
/* Automação "Pesagens pendentes": regras puras (sem banco, sem rede).
   Entrada: linhas (arrays) da exportação SAP de tickets de pesagem.
   Saída: tickets normalizados e resumo por centro. */

const norm = v => String(v ?? '').replace(/\s+/g, ' ').trim();
const REQUIRED = ['Cen.', 'Ticket', 'Tipo de Ticket', 'Data Entrada', 'Hora Entrada', 'Data Saída', 'Desativado?', 'Peso Bruto', 'Peso Tara'];
const DEFAULT_PENDING_HOURS = 24;

function parseKg(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const s = norm(v).replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return s && Number.isFinite(n) ? n : 0;
}

// Aceita "DD.MM.AAAA", "DD/MM/AAAA", "AAAA-MM-DD" e Date. Retorna {y,m,d} ou null.
function parseDay(v) {
  if (v instanceof Date && Number.isFinite(v.valueOf())) return { y: v.getUTCFullYear(), m: v.getUTCMonth() + 1, d: v.getUTCDate() };
  const s = norm(v);
  let m = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(s);
  if (m) return valid({ y: +m[3], m: +m[2], d: +m[1] });
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? valid({ y: +m[1], m: +m[2], d: +m[3] }) : null;
}
function valid(x) {
  const t = new Date(Date.UTC(x.y, x.m - 1, x.d));
  return t.getUTCFullYear() === x.y && t.getUTCMonth() === x.m - 1 && t.getUTCDate() === x.d ? x : null;
}
function parseClock(v) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(norm(v));
  return m && +m[1] < 24 && +m[2] < 60 ? { h: +m[1], mi: +m[2], s: +(m[3] || 0) } : { h: 0, mi: 0, s: 0 };
}
// Horário "de parede" do SAP, sem fuso: usamos UTC apenas como relógio neutro.
function stamp(dayValue, timeValue) {
  const d = parseDay(dayValue);
  if (!d) return null;
  const t = parseClock(timeValue);
  return Date.UTC(d.y, d.m - 1, d.d, t.h, t.mi, t.s);
}

function findHeader(rows) {
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const names = (rows[i] || []).map(norm);
    if (names.includes('Ticket') && names.includes('Cen.')) {
      const index = {};
      names.forEach((n, c) => { if (n && !(n in index)) index[n] = c; });
      return { row: i, index };
    }
  }
  throw new Error('Não encontrei o cabeçalho da exportação (colunas "Cen." e "Ticket"). Confira se o arquivo é a exportação de pesagens do SAP.');
}

function parseTickets(rows) {
  const { row, index } = findHeader(rows);
  const missing = REQUIRED.filter(n => !(n in index));
  if (missing.length) throw new Error('Colunas ausentes na exportação: ' + missing.join(', ') + '.');
  const get = (r, name) => (name in index ? r[index[name]] : '');
  const tickets = [];
  const seen = new Set();
  let skipped = 0;
  for (let i = row + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const id = norm(get(r, 'Ticket'));
    if (!id) continue; // linhas auxiliares do relatório SAP (hora de criação, descrição)
    const center = norm(get(r, 'Cen.')).toUpperCase();
    const entryAt = stamp(get(r, 'Data Entrada'), get(r, 'Hora Entrada'));
    if (!center || entryAt === null || seen.has(center + ':' + id)) { skipped++; continue; }
    seen.add(center + ':' + id);
    const exitDay = parseDay(get(r, 'Data Saída'));
    tickets.push({
      center, ticket: id,
      type: norm(get(r, 'Tipo de Ticket')).toUpperCase(),
      entryAt,
      exitAt: exitDay ? stamp(get(r, 'Data Saída'), get(r, 'Hora Saída')) : null,
      deactivated: norm(get(r, 'Desativado?')).toUpperCase() === 'X',
      deactivationReason: norm(get(r, 'Motivo da Desativação')),
      material: norm(get(r, 'Material')),
      plate: norm(get(r, 'Caminhão')),
      driver: norm(get(r, 'Transportadora/Motorista')),
      user: norm(get(r, 'Nome Usuário')),
      grossKg: parseKg(get(r, 'Peso Bruto')),
      tareKg: parseKg(get(r, 'Peso Tara')),
      observation: norm(get(r, 'Observação')),
    });
  }
  return { tickets, skipped };
}

// Aberto = não desativado e sem data de saída.
const isOpen = t => !t.deactivated && t.exitAt === null;
// Qual pesagem ainda falta: ticket de entrada pesa bruto→tara; o de saída, tara→bruto.
function missingWeight(t) {
  if (t.tareKg === 0 && t.grossKg === 0) return 'bruto e tara';
  if (t.tareKg === 0) return 'tara';
  if (t.grossKg === 0) return 'bruto';
  return 'saída';
}

function analyze(tickets, { pendingAfterHours = DEFAULT_PENDING_HOURS, asOf = null, knownCenters = [] } = {}) {
  if (!tickets.length) throw new Error('Nenhum ticket de pesagem encontrado no arquivo.');
  const ref = asOf ?? tickets.reduce((m, t) => Math.max(m, t.entryAt, t.exitAt ?? 0), 0);
  const centers = new Map();
  const ensure = code => {
    if (!centers.has(code)) centers.set(code, { code, total: 0, completed: 0, deactivated: 0, open: 0, pending: 0, inProgress: 0, tickets: [] });
    return centers.get(code);
  };
  knownCenters.forEach(c => ensure(String(c).toUpperCase()));
  for (const t of tickets) {
    const c = ensure(t.center);
    c.total++;
    if (t.deactivated) { c.deactivated++; continue; }
    if (t.exitAt !== null) { c.completed++; continue; }
    const ageHours = Math.max(0, (ref - t.entryAt) / 3600000);
    const status = ageHours >= pendingAfterHours ? 'pendente' : 'em_andamento';
    c.open++;
    status === 'pendente' ? c.pending++ : c.inProgress++;
    c.tickets.push({ ...t, ageHours: Math.round(ageHours * 10) / 10, status, missing: missingWeight(t) });
  }
  const list = [...centers.values()].sort((a, b) => a.code.localeCompare(b.code));
  list.forEach(c => c.tickets.sort((a, b) => b.ageHours - a.ageHours || a.ticket.localeCompare(b.ticket)));
  const sum = k => list.reduce((n, c) => n + c[k], 0);
  return {
    asOf: ref, pendingAfterHours,
    totals: { tickets: sum('total'), completed: sum('completed'), deactivated: sum('deactivated'), open: sum('open'), pending: sum('pending'), inProgress: sum('inProgress') },
    period: { from: tickets.reduce((m, t) => Math.min(m, t.entryAt), Infinity), to: tickets.reduce((m, t) => Math.max(m, t.entryAt), 0) },
    centers: list,
  };
}

module.exports = { parseTickets, analyze, parseKg, parseDay, stamp, isOpen, missingWeight, DEFAULT_PENDING_HOURS };
