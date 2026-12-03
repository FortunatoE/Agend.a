const test = require('node:test');
const assert = require('node:assert/strict');
const { validateAgent, cleanMetrics, cleanRunFields, resolveWindow, healthOf, summarize, AgentError } = require('../lib/agents-health');

const NOW = Date.parse('2026-12-10T12:00:00Z');
const ago = (hours) => new Date(NOW - hours * 3600000).toISOString();
const agent = (o = {}) => ({ enabled: true, schedule_hours: 24, stuck_minutes: 30, created_at: ago(500), ...o });
const run = (status, hoursAgo, o = {}) => ({ status, started_at: ago(hoursAgo), finished_at: status === 'running' ? null : ago(hoursAgo), last_heartbeat_at: null, error: null, summary: '', ...o });
const state = (a, runs) => healthOf(a, runs, NOW).state;

test('cadastro: valida e normaliza', () => {
  const v = validateAgent({ slug: ' Resumo-Diario ', name: ' Resumo ', kind: 'ai_agent', schedule_hours: '24', owner: 'Ana' });
  assert.equal(v.slug, 'resumo-diario');
  assert.equal(v.name, 'Resumo');
  assert.equal(v.schedule_hours, 24);
  assert.equal(v.stuck_minutes, 30);
  for (const bad of [{ slug: 'A', name: 'x', kind: 'flow' }, { slug: 'ok-slug', name: '', kind: 'flow' }, { slug: 'ok-slug', name: 'x', kind: 'robo' },
    { slug: 'ok-slug', name: 'x', kind: 'flow', schedule_hours: 0 }, { slug: 'ok-slug', name: 'x', kind: 'flow', schedule_hours: 1.5 }]) {
    assert.throws(() => validateAgent(bad), e => e instanceof AgentError && e.status === 400);
  }
  assert.equal(validateAgent({ schedule_hours: '' }, { partial: true }).schedule_hours, null);
  assert.deepEqual(Object.keys(validateAgent({ enabled: false }, { partial: true })), ['enabled']);
});

test('métricas: aceita só o conhecido', () => {
  assert.deepEqual(cleanMetrics({ tokens_in: 10, cost_usd: '0.5', model: ' claude ', lixo: 'x' }), { tokens_in: 10, cost_usd: 0.5, model: 'claude' });
  assert.deepEqual(cleanMetrics(undefined), {});
  assert.throws(() => cleanMetrics({ cost_usd: -1 }), /cost_usd/);
  assert.throws(() => cleanMetrics({ items: 'abc' }), /items/);
  assert.throws(() => cleanMetrics([1]), /objeto/);
});

test('campos da execução: status e origem', () => {
  assert.equal(cleanRunFields({ status: 'success' }, { requireStatus: true }).status, 'success');
  assert.throws(() => cleanRunFields({ status: 'running' }, { requireStatus: true }), /Status/);
  assert.throws(() => cleanRunFields({}, { requireStatus: true }), /Status/);
  assert.throws(() => cleanRunFields({ trigger: 'xx' }), /Origem/);
  assert.equal(cleanRunFields({ error: '  ' }).error, null);
  assert.equal(cleanRunFields({ summary: 'x'.repeat(900) }).summary.length, 500);
});

test('janela de uma execução reportada de uma vez', () => {
  const w = resolveWindow({ duration_ms: 5000 }, NOW);
  assert.equal(w.finishedAt, NOW);
  assert.equal(w.startedAt, NOW - 5000);
  const past = resolveWindow({ started_at: ago(2), duration_ms: 60000 }, NOW);
  assert.equal(past.durationMs, 60000);
  assert.throws(() => resolveWindow({ started_at: ago(24 * 8) }, NOW), /started_at/);
  assert.throws(() => resolveWindow({ started_at: 'ontem' }, NOW), /started_at/);
  assert.throws(() => resolveWindow({ duration_ms: -1 }, NOW), /duration_ms/);
});

test('saúde: sem execução, saudável, falhou', () => {
  assert.equal(state(agent({ schedule_hours: null }), []), 'sem_execucao');
  assert.equal(state(agent(), [run('success', 2)]), 'saudavel');
  assert.equal(state(agent(), [run('failed', 2, { error: 'timeout' }), run('success', 30)]), 'falhou');
  assert.equal(healthOf(agent(), [run('failed', 2, { error: 'timeout' })], NOW).detail, 'timeout');
  assert.equal(state(agent(), [run('cancelled', 1), run('success', 5)]), 'saudavel');
});

test('saúde: atrasado respeita a tolerância e o fluxo sem cadência', () => {
  assert.equal(state(agent(), [run('success', 25)]), 'saudavel'); // 1 h de atraso < tolerância de 6 h
  assert.equal(state(agent(), [run('success', 40)]), 'atrasado'); // 16 h de atraso
  assert.equal(state(agent({ schedule_hours: null }), [run('success', 9999)]), 'saudavel'); // sob demanda
  assert.equal(state(agent({ created_at: ago(100) }), []), 'atrasado'); // nunca executou e já passou do prazo
  assert.equal(state(agent({ created_at: ago(3) }), []), 'sem_execucao'); // acabou de ser criado
});

test('saúde: executando, travado e execução antiga abandonada', () => {
  assert.equal(state(agent(), [run('running', 0.1, { last_heartbeat_at: ago(0.05) })]), 'executando');
  assert.equal(state(agent(), [run('running', 2)]), 'travado');
  assert.equal(state(agent(), [run('running', 2, { last_heartbeat_at: ago(0.1) })]), 'executando'); // o sinal de vida conta
  assert.match(healthOf(agent(), [run('running', 2)], NOW).detail, /sem sinal há 120 min/);
  // "running" antigo, mas já houve execução depois: não deve acusar travamento.
  assert.equal(state(agent(), [run('success', 1), run('running', 50)]), 'saudavel');
});

test('saúde: desativado vence tudo; taxa de sucesso e próxima execução', () => {
  assert.equal(state(agent({ enabled: false }), [run('failed', 1)]), 'desativado');
  const h = healthOf(agent(), [run('success', 1), run('failed', 2), run('success', 3), run('success', 4)], NOW);
  assert.equal(h.successRate, 75);
  assert.equal(h.nextExpectedAt, new Date(NOW - 3600000 + 24 * 3600000).toISOString());
  assert.equal(healthOf(agent(), [], NOW).successRate, null);
});

test('resumo da frota', () => {
  const list = ['saudavel', 'saudavel', 'falhou', 'atrasado', 'executando', 'desativado', 'sem_execucao'].map(s => ({ health: { state: s } }));
  assert.deepEqual(summarize(list), { total: 7, healthy: 2, running: 1, attention: 2, idle: 2, byState: { saudavel: 2, falhou: 1, atrasado: 1, executando: 1, desativado: 1, sem_execucao: 1 } });
});
