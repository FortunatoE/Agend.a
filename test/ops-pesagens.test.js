const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTickets, analyze, parseKg, missingWeight } = require('../lib/ops-pesagens');
const { buildEmail } = require('../lib/ops-email');
const { healthOf, cleanEmails, AUTOMATIONS } = require('../lib/ops-db');

const HEADER = ['', '', 'Safra', 'Cen.', 'Ticket', 'Tipo de Ticket', 'Peso Bruto', 'Peso Tara', 'Data Entrada', 'Hora Entrada', 'Data Saída', 'Hora Saída',
  'Caminhão', 'Transportadora/Motorista', 'Nome Usuário', 'Material', 'Observação', 'Material', 'Desativado?', 'Motivo da Desativação'];
function row(o) {
  const r = [];
  const set = (name, v) => { r[HEADER.indexOf(name)] = v; };
  set('Cen.', o.center); set('Ticket', o.ticket); set('Tipo de Ticket', o.type || 'S');
  set('Peso Bruto', o.gross ?? '0,000'); set('Peso Tara', o.tare ?? '0,000');
  set('Data Entrada', o.day || '01.12.2026'); set('Hora Entrada', o.time || '08:00:00');
  set('Data Saída', o.exitDay || ''); set('Hora Saída', o.exitDay ? '09:00:00' : '00:00:00');
  set('Caminhão', 'ABC1D23'); set('Transportadora/Motorista', 'JOÃO <script>'); set('Nome Usuário', 'USR');
  set('Material', o.material || 'CAROCO'); set('Desativado?', o.off ? 'X' : ''); set('Motivo da Desativação', o.off ? 'ABERTO ERRADO' : '');
  return r;
}
// Layout real do SAP: linhas em branco antes do cabeçalho e uma linha auxiliar após cada ticket.
const aux = ['', '', '', '', '', '', '', '00:00:00'];
const sample = () => [[], HEADER, ['Descrição Status'], aux,
  row({ center: 'FBE1', ticket: '100', type: 'E', day: '23.11.2026', time: '07:00:00', gross: '74.030,000' }), aux,
  row({ center: 'FBE1', ticket: '101', day: '01.12.2026', time: '09:00:00', tare: '13.860,000' }), aux,
  row({ center: 'FAE1', ticket: '102', exitDay: '01.12.2026', gross: '71.000,000', tare: '30.530,000' }), aux,
  row({ center: 'FAE1', ticket: '103', off: true, tare: '13.990,000' }), aux,
  row({ center: 'FCD2', ticket: '104', exitDay: '30.11.2026', gross: '1,000', tare: '1,000' }), aux,
  row({ center: 'FBE1', ticket: '100' }), aux, // duplicado
];

test('números e datas no formato brasileiro', () => {
  assert.equal(parseKg('71.000,000'), 71000);
  assert.equal(parseKg(''), 0);
  assert.equal(parseKg('0,000'), 0);
  assert.equal(parseKg(12.5), 12.5);
});

test('lê tickets ignorando linhas auxiliares e duplicados', () => {
  const { tickets, skipped } = parseTickets(sample());
  assert.equal(tickets.length, 5);
  assert.equal(skipped, 1);
  assert.equal(tickets[0].center, 'FBE1');
  assert.equal(tickets[0].grossKg, 74030);
  assert.equal(tickets[2].exitAt !== null, true);
  assert.equal(tickets[3].deactivated, true);
});

test('erro claro quando o layout do SAP muda', () => {
  assert.throws(() => parseTickets([['a', 'b']]), /cabeçalho/);
  const broken = sample().map(r => r.slice());
  broken[1][HEADER.indexOf('Data Saída')] = 'Saída';
  assert.throws(() => parseTickets(broken), /Data Saída/);
});

test('aberto = sem saída e não desativado; pendente depende das horas', () => {
  const { tickets } = parseTickets(sample());
  const a = analyze(tickets);
  assert.deepEqual(a.totals, { tickets: 5, completed: 2, deactivated: 1, open: 2, pending: 1, inProgress: 1 });
  const fbe1 = a.centers.find(c => c.code === 'FBE1');
  assert.equal(fbe1.pending, 1);
  assert.equal(fbe1.tickets[0].ticket, '100'); // mais antigo primeiro
  assert.equal(fbe1.tickets[0].missing, 'tara');
  assert.equal(fbe1.tickets[1].missing, 'bruto');
  assert.equal(a.centers.find(c => c.code === 'FAE1').open, 0);
  // O ticket 101 entrou na própria hora de referência (idade 0 h): só vira pendente com limite 0.
  assert.equal(analyze(tickets, { pendingAfterHours: 1 }).totals.pending, 1);
  assert.equal(analyze(tickets, { pendingAfterHours: 0 }).totals.pending, 2);
});

test('centros conhecidos sem movimento aparecem zerados', () => {
  const { tickets } = parseTickets(sample());
  const a = analyze(tickets, { knownCenters: ['fnx1'] });
  const c = a.centers.find(x => x.code === 'FNX1');
  assert.equal(c.open, 0);
  assert.equal(c.total, 0);
});

test('missingWeight', () => {
  assert.equal(missingWeight({ grossKg: 0, tareKg: 0 }), 'bruto e tara');
  assert.equal(missingWeight({ grossKg: 5, tareKg: 0 }), 'tara');
});

test('e-mail escapa HTML do SAP e destaca pendentes', () => {
  const { tickets } = parseTickets(sample());
  const a = analyze(tickets);
  const mail = buildEmail(a.centers.find(c => c.code === 'FBE1'), a);
  assert.match(mail.subject, /FBE1 · 1 ticket pendente · 01\/12\/2026/);
  assert.ok(!mail.html.includes('<script>'));
  assert.match(mail.html, /JOÃO &lt;script&gt;/);
  assert.match(mail.html, /Pendentes há mais de 24 h \(1\)/);
  assert.match(mail.html, /Em andamento \(1\)/);
  assert.match(mail.text, /PENDENTES/);
});

test('e-mail de centro sem pendência', () => {
  const { tickets } = parseTickets(sample());
  const a = analyze(tickets);
  const mail = buildEmail(a.centers.find(c => c.code === 'FCD2'), a);
  assert.match(mail.subject, /nenhum ticket pendente/);
  assert.match(mail.html, /Nenhum ticket pendente há mais de 24 h/);
});

test('validação de e-mails dos centros', () => {
  assert.deepEqual(cleanEmails('A@x.com; b@x.com, a@x.com'), ['a@x.com', 'b@x.com']);
  assert.throws(() => cleanEmails('sem-arroba'), /inválido/);
  assert.throws(() => cleanEmails(Array.from({ length: 21 }, (_, i) => 'u' + i + '@x.com')), /20/);
});

test('saúde da automação', () => {
  const meta = AUTOMATIONS.pesagens_pendentes, now = Date.parse('2026-12-10T12:00:00Z');
  const run = (status, iso) => ({ status, finished_at: iso, started_at: iso, error: status === 'failed' ? 'x' : null });
  assert.equal(healthOf(meta, [], now).state, 'sem_execucao');
  assert.equal(healthOf(meta, [run('success', '2026-12-08T12:00:00Z')], now).state, 'saudavel');
  assert.equal(healthOf(meta, [run('success', '2026-11-30T12:00:00Z')], now).state, 'atrasada');
  const failed = healthOf(meta, [run('failed', '2026-12-09T12:00:00Z'), run('success', '2026-12-01T12:00:00Z')], now);
  assert.equal(failed.state, 'falhou');
  assert.equal(failed.successRate, 50);
});
