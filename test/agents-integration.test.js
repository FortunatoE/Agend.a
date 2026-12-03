'use strict';
/* Agentes de ponta a ponta contra PostgreSQL: cadastro, chaves, execuções, saúde e permissões. */
const test = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.AGEND_TEST_DATABASE_URL;

function fakeRes() {
  return { code: 200, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
}

test('PostgreSQL: agentes (cadastro, chaves, execuções e saúde)', { skip: !url }, async () => {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/agend_test') throw Error('Use apenas o banco local descartável agend_test.');
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const sql = { query: (q, p) => client.query(q, p).then(r => r.rows) };
  let user = { id: 1, is_admin: true };
  const corePath = require.resolve('../api/_core');
  require.cache[corePath] = { id: corePath, filename: corePath, loaded: true, exports: {
    database: () => sql, bootstrap: async () => {}, session: async () => ({ sql, user }),
    body: req => (typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {}),
    unauth: res => res.status(401).json({ error: 'login' }), forbidden: res => res.status(403).json({ error: 'perfil' }),
  } };
  const handler = require('../api/agents');
  const call = async req => { const res = fakeRes(); await handler({ headers: {}, query: {}, ...req }, res); return res; };
  const admin = (method, query, body) => call({ method, query, body });
  const as = (key, method, query, body) => call({ method, query, body, headers: { authorization: 'Bearer ' + key } });
  try {
    await sql.query('DROP SCHEMA IF EXISTS agents_test CASCADE');
    await sql.query('CREATE SCHEMA agents_test');
    await sql.query('SET search_path TO agents_test');

    // Permissões do painel.
    user = { id: 2, is_admin: false };
    assert.equal((await admin('GET', { action: 'overview' })).code, 403);
    user = null;
    assert.equal((await admin('GET', { action: 'overview' })).code, 401);
    user = { id: 1, is_admin: true };

    // O agente do sistema (pesagens) já vem cadastrado, sem chave.
    let res = await admin('GET', { action: 'overview' });
    assert.equal(res.code, 200);
    const pesagens = res.body.agents.find(a => a.slug === 'pesagens-pendentes');
    assert.ok(pesagens);
    assert.equal(pesagens.system, true);
    assert.equal(pesagens.has_key, false);
    assert.equal(pesagens.health.state, 'sem_execucao');
    assert.equal((await admin('DELETE', { action: 'delete', id: String(pesagens.id) })).code, 400);

    // Cadastro: validação, duplicado e chave mostrada uma vez.
    assert.equal((await admin('POST', { action: 'create' }, { slug: 'X', name: 'a', kind: 'ai_agent' })).code, 400);
    res = await admin('POST', { action: 'create' }, { slug: 'resumo-diario', name: 'Resumo diário', kind: 'ai_agent', owner: 'Ana', schedule_hours: 24 });
    assert.equal(res.code, 201);
    assert.match(res.body.api_key, /^agk_[A-Za-z0-9_-]{43}$/);
    assert.equal(res.body.agent.key_prefix, res.body.api_key.slice(0, 8));
    assert.equal('api_key_hash' in res.body.agent, false);
    const key = res.body.api_key, id = String(res.body.agent.id);
    assert.equal((await admin('POST', { action: 'create' }, { slug: 'resumo-diario', name: 'Outro', kind: 'flow' })).code, 409);
    const stored = (await sql.query('SELECT api_key_hash FROM agents WHERE slug=$1', ['resumo-diario']))[0].api_key_hash;
    assert.notEqual(stored, key); // só o hash é guardado

    // Chaves: inválida, e uma chave de agente não acessa o painel.
    assert.equal((await as('agk_' + 'x'.repeat(43), 'GET', { action: 'ping' })).code, 401);
    assert.equal((await as(key, 'GET', { action: 'overview' })).code, 403);
    assert.equal((await as(key, 'GET', { action: 'ping' })).body.agent.slug, 'resumo-diario');
    assert.equal((await as(key, 'GET', { action: 'run-start' })).code, 405);

    // Ciclo completo: start → heartbeat → finish com métricas.
    res = await as(key, 'POST', { action: 'run-start' }, { external_id: 'manha-1', trigger: 'schedule', summary: 'iniciando' });
    assert.equal(res.code, 200);
    const runId = res.body.run.id;
    assert.equal(res.body.run.status, 'running');
    assert.equal((await as(key, 'POST', { action: 'run-start' }, { external_id: 'manha-1' })).body.run.id, runId); // idempotente
    assert.equal((await as(key, 'POST', { action: 'run-heartbeat' }, { run_id: runId, summary: '50%' })).body.run.summary, '50%');
    res = await admin('GET', { action: 'overview' });
    assert.equal(res.body.agents.find(a => a.slug === 'resumo-diario').health.state, 'executando');
    assert.equal((await as(key, 'POST', { action: 'run-finish' }, { run_id: runId, status: 'running' })).code, 400);
    res = await as(key, 'POST', { action: 'run-finish' }, { run_id: runId, status: 'success', summary: 'ok', metrics: { tokens_in: 1000, tokens_out: 200, cost_usd: 0.04, model: 'modelo-x', lixo: 1 } });
    assert.equal(res.code, 200);
    assert.equal(res.body.run.status, 'success');
    assert.ok(res.body.run.duration_ms >= 0);
    assert.deepEqual(res.body.run.metrics, { tokens_in: 1000, tokens_out: 200, cost_usd: 0.04, model: 'modelo-x' });
    assert.equal((await as(key, 'POST', { action: 'run-finish' }, { run_id: runId, status: 'success' })).code, 200); // retry inofensivo
    assert.equal((await as(key, 'POST', { action: 'run-finish' }, { run_id: runId, status: 'failed' })).code, 409);
    assert.equal((await as(key, 'POST', { action: 'run-heartbeat' }, { run_id: runId })).code, 409);
    assert.equal((await as(key, 'POST', { action: 'run-finish' }, { run_id: 999999, status: 'success' })).code, 404);

    // Reporte em uma chamada só (ideal para Power Automate), idempotente por external_id.
    res = await as(key, 'POST', { action: 'report' }, { status: 'failed', error: 'API fora do ar', duration_ms: 1500, external_id: 'manha-2', metrics: { cost_usd: 0.01 } });
    assert.equal(res.code, 200);
    assert.equal(res.body.duplicate, false);
    const failedId = res.body.run.id;
    res = await as(key, 'POST', { action: 'report' }, { status: 'success', external_id: 'manha-2' });
    assert.equal(res.body.duplicate, true);
    assert.equal(res.body.run.id, failedId);
    assert.equal(res.body.run.status, 'failed'); // o primeiro reporte prevalece

    // Visão geral: falhou, sinais agregados e uso dos últimos 7 dias.
    res = await admin('GET', { action: 'overview' });
    let me = res.body.agents.find(a => a.slug === 'resumo-diario');
    assert.equal(me.health.state, 'falhou');
    assert.equal(me.health.detail, 'API fora do ar');
    assert.equal(me.usage7d.runs, 2);
    assert.equal(me.usage7d.tokens, 1200);
    assert.ok(Math.abs(me.usage7d.cost_usd - 0.05) < 1e-9);
    assert.deepEqual(me.recent, ['success', 'failed']);
    assert.ok(res.body.summary.attention >= 1);

    // Travado: execução aberta sem sinal além do limite.
    res = await as(key, 'POST', { action: 'run-start' }, {});
    await sql.query("UPDATE agent_runs SET started_at=NOW()-INTERVAL '2 hours',last_heartbeat_at=NOW()-INTERVAL '2 hours' WHERE id=$1", [res.body.run.id]);
    res = await admin('GET', { action: 'overview' });
    me = res.body.agents.find(a => a.slug === 'resumo-diario');
    assert.equal(me.health.state, 'travado');

    // Detalhe com histórico.
    res = await admin('GET', { action: 'agent', id });
    assert.equal(res.body.runs.length, 3);
    assert.equal(res.body.agent.slug, 'resumo-diario');
    assert.equal((await admin('GET', { action: 'agent', id: '999999' })).code, 404);

    // Edição: o identificador não muda; desativar bloqueia o agente.
    res = await admin('PATCH', { action: 'update', id }, { name: 'Resumo diário v2', slug: 'trocado', schedule_hours: null, enabled: false });
    assert.equal(res.code, 200);
    assert.equal(res.body.agent.slug, 'resumo-diario');
    assert.equal(res.body.agent.name, 'Resumo diário v2');
    assert.equal(res.body.agent.schedule_hours, null);
    assert.equal((await as(key, 'POST', { action: 'run-start' }, {})).code, 403);
    assert.equal((await as(key, 'GET', { action: 'ping' })).code, 200); // ping continua para diagnóstico
    assert.equal((await admin('PATCH', { action: 'update', id }, {})).code, 400);
    res = await admin('GET', { action: 'overview' });
    assert.equal(res.body.agents.find(a => a.slug === 'resumo-diario').health.state, 'desativado');
    await admin('PATCH', { action: 'update', id }, { enabled: true });

    // Rotação de chave: a antiga deixa de valer.
    res = await admin('POST', { action: 'rotate-key', id });
    assert.equal(res.code, 200);
    const fresh = res.body.api_key;
    assert.notEqual(fresh, key);
    assert.equal((await as(key, 'GET', { action: 'ping' })).code, 401);
    assert.equal((await as(fresh, 'GET', { action: 'ping' })).code, 200);

    // O agente do sistema pode receber uma chave e reportar.
    res = await admin('POST', { action: 'rotate-key', id: String(pesagens.id) });
    assert.equal((await as(res.body.api_key, 'POST', { action: 'report' }, { status: 'success' })).code, 200);

    // Excluir remove o agente e suas execuções.
    assert.equal((await admin('DELETE', { action: 'delete', id })).code, 200);
    assert.equal((await sql.query('SELECT count(*)::int AS n FROM agent_runs WHERE agent_id=$1', [Number(id)]))[0].n, 0);
    assert.equal((await as(fresh, 'GET', { action: 'ping' })).code, 401);
  } finally {
    await sql.query('SET search_path TO public').catch(() => {});
    await sql.query('DROP SCHEMA IF EXISTS agents_test CASCADE').catch(() => {});
    await client.end();
  }
});
