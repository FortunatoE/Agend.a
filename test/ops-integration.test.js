'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const url = process.env.AGEND_TEST_DATABASE_URL;

function fakeRes() {
  return { code: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
}
async function xlsx() {
  const header = ['Cen.', 'Ticket', 'Tipo de Ticket', 'Peso Bruto', 'Peso Tara', 'Data Entrada', 'Hora Entrada', 'Data Saída', 'Desativado?', 'Material'];
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Data');
  [[], header,
    ['FBE1', '1', 'E', '74.030,000', '0,000', '23.11.2026', '07:00:00', '', '', 'CALCARIO'],
    ['FBE1', '2', 'S', '0,000', '10,000', '01.12.2026', '07:00:00', '', '', 'SUCATA'],
    ['FAE1', '3', 'S', '9,000', '5,000', '01.12.2026', '06:00:00', '01.12.2026', '', 'CAROCO']].forEach(r => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('PostgreSQL: módulo Automações (execução, relatório, e-mail e saúde)', { skip: !url }, async () => {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/agend_test') throw Error('Use apenas o banco local descartável agend_test.');
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const sql = { query: async (q, p) => (await client.query(q, p)).rows };
  let user = { id: 1, is_admin: true };
  const corePath = require.resolve('../api/_core');
  require.cache[corePath] = { id: corePath, filename: corePath, loaded: true, exports: {
    database: () => sql, bootstrap: async () => {}, session: async () => ({ sql, user }),
    body: req => (typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {}),
    unauth: res => res.status(401).json({ error: 'login' }), forbidden: res => res.status(403).json({ error: 'perfil' }),
  } };
  const handler = require('../api/ops');
  const call = async (req) => { const res = fakeRes(); await handler({ headers: {}, query: {}, ...req }, res); return res; };
  try {
    await sql.query('BEGIN');
    await sql.query("CREATE TABLE IF NOT EXISTS app_users(id SERIAL PRIMARY KEY,username TEXT)");
    await sql.query("INSERT INTO app_users(id,username) VALUES(1,'admin') ON CONFLICT DO NOTHING");

    // Perfil não administrador não acessa o módulo.
    user = { id: 2, is_admin: false };
    assert.equal((await call({ method: 'GET', query: { action: 'overview' } })).code, 403);
    user = { id: 1, is_admin: true };

    // Sem execuções: saúde "sem_execucao".
    let res = await call({ method: 'GET', query: { action: 'overview' } });
    assert.equal(res.code, 200);
    assert.equal(res.body.automations[0].health.state, 'sem_execucao');

    // Destinatários.
    res = await call({ method: 'PUT', query: { action: 'centers' }, body: { centers: [{ code: 'fbe1', name: 'Boa Esperança', emails: 'gerente@x.com; balanca@x.com' }, { code: 'FAE1', emails: [] }] } });
    assert.equal(res.code, 200);
    assert.deepEqual(res.body.centers.find(c => c.code === 'FBE1').emails, ['gerente@x.com', 'balanca@x.com']);
    assert.equal((await call({ method: 'PUT', query: { action: 'centers' }, body: { centers: [{ code: 'FBE1', emails: 'invalido' }] } })).code, 400);

    // Upload binário.
    res = await call({ method: 'POST', query: { action: 'pesagens-upload', filename: 'p.xlsx' }, body: await xlsx() });
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.equal(res.body.totals.open, 2);
    assert.equal(res.body.totals.pending, 1);
    const runId = res.body.run_id;

    // Upload JSON/base64 (formato típico do Power Automate).
    res = await call({ method: 'POST', query: { action: 'pesagens-upload' }, body: { filename: 'b.xlsx', content_base64: (await xlsx()).toString('base64') } });
    assert.equal(res.code, 200);

    // Arquivo inválido vira falha registrada no histórico (e derruba a saúde).
    res = await call({ method: 'POST', query: { action: 'pesagens-upload' }, body: Buffer.from('nao e xlsx') });
    assert.equal(res.code, 422);
    res = await call({ method: 'GET', query: { action: 'overview' } });
    assert.equal(res.body.automations[0].health.state, 'falhou');
    assert.equal(res.body.automations[0].recentRuns[0].status, 'failed');

    // Relatório: um item por centro, com e-mail pronto.
    res = await call({ method: 'GET', query: { action: 'report', run: String(runId) } });
    assert.equal(res.code, 200);
    const fbe1 = res.body.centers.find(c => c.center === 'FBE1'), fae1 = res.body.centers.find(c => c.center === 'FAE1');
    assert.equal(fbe1.to, 'gerente@x.com;balanca@x.com');
    assert.equal(fbe1.send, true);
    assert.equal(fbe1.pending, 1);
    assert.match(fbe1.subject, /FBE1 · 1 ticket pendente/);
    assert.equal(fae1.send, false);
    assert.equal(fae1.email_status, 'sem_destinatario');

    // Retorno do Power Automate marca como enviado e o relatório deixa de pedir reenvio.
    res = await call({ method: 'POST', query: { action: 'email-status' }, body: { run_id: runId, center: 'FBE1', status: 'enviado' } });
    assert.equal(res.code, 200);
    res = await call({ method: 'GET', query: { action: 'report', run: 'latest' } });
    assert.equal(res.body.run_id !== runId, true); // "latest" = execução bem-sucedida mais recente
    res = await call({ method: 'GET', query: { action: 'report', run: String(runId) } });
    assert.equal(res.body.centers.find(c => c.center === 'FBE1').send, false);
    assert.equal((await call({ method: 'POST', query: { action: 'email-status' }, body: { run_id: runId, center: 'XXXX', status: 'enviado' } })).code, 404);

    // Autenticação por token: só as ações do robô.
    user = null;
    process.env.OPS_API_TOKEN = 'a'.repeat(40);
    const auth = { authorization: 'Bearer ' + 'a'.repeat(40) };
    assert.equal((await call({ method: 'GET', query: { action: 'report' }, headers: auth })).code, 200);
    assert.equal((await call({ method: 'GET', query: { action: 'overview' }, headers: auth })).code, 403);
    assert.equal((await call({ method: 'PUT', query: { action: 'centers' }, headers: auth, body: { centers: [] } })).code, 403);
    assert.equal((await call({ method: 'GET', query: { action: 'report' }, headers: { authorization: 'Bearer ' + 'b'.repeat(40) } })).code, 401);
    assert.equal((await call({ method: 'GET', query: { action: 'report' } })).code, 401);
    delete process.env.OPS_API_TOKEN;
  } finally {
    await sql.query('ROLLBACK').catch(() => {});
    await client.end();
  }
});
