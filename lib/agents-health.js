'use strict';
/* Regras puras de agentes: validação de cadastro, métricas e cálculo de saúde. Sem banco nem rede. */

class AgentError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const KINDS = { ai_agent: 'Agente de IA', flow: 'Fluxo (Power Automate)', script: 'Script' };
const RUN_STATUSES = ['running', 'success', 'failed', 'cancelled'];
const FINAL_STATUSES = ['success', 'failed', 'cancelled'];
const TRIGGERS = ['schedule', 'manual', 'api', 'upload', 'agent'];
const DEFAULT_STUCK_MINUTES = 30;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const NUMERIC_METRICS = ['tokens_in', 'tokens_out', 'cost_usd', 'items'];
const MAX_AGE_MS = 7 * 86400000;

const text = (v, max) => String(v ?? '').trim().slice(0, max);
const bad = message => { throw new AgentError(400, message); };

function intOrNull(v, min, max, label) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) bad(`${label} inválido(a): informe um número inteiro entre ${min} e ${max}.`);
  return n;
}

// Valida o cadastro. Em modo parcial (edição) só devolve os campos presentes.
function validateAgent(input, { partial = false } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const has = k => src[k] !== undefined;
  const out = {};
  if (!partial || has('slug')) {
    const slug = text(src.slug, 60).toLowerCase();
    if (!SLUG_RE.test(slug)) bad('Identificador inválido: use 2 a 40 letras minúsculas, números ou hífen.');
    out.slug = slug;
  }
  if (!partial || has('name')) {
    const name = text(src.name, 80);
    if (!name) bad('Informe o nome do agente.');
    out.name = name;
  }
  if (!partial || has('kind')) {
    const kind = text(src.kind, 20);
    if (!KINDS[kind]) bad('Tipo inválido: use ai_agent, flow ou script.');
    out.kind = kind;
  }
  if (!partial || has('description')) out.description = text(src.description, 300);
  if (!partial || has('owner')) out.owner = text(src.owner, 80);
  if (!partial || has('schedule_hours')) out.schedule_hours = intOrNull(src.schedule_hours, 1, 8760, 'Intervalo esperado (horas)');
  if (!partial || has('stuck_minutes')) out.stuck_minutes = intOrNull(src.stuck_minutes ?? DEFAULT_STUCK_MINUTES, 1, 1440, 'Tempo para considerar travado (minutos)');
  if (has('enabled')) out.enabled = src.enabled === true;
  return out;
}

// Só aceita métricas conhecidas; descarta o resto para o banco não virar depósito de qualquer coisa.
function cleanMetrics(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) bad('Métricas inválidas: envie um objeto.');
  const out = {};
  for (const key of NUMERIC_METRICS) {
    if (input[key] === undefined || input[key] === null) continue;
    const n = Number(input[key]);
    if (!Number.isFinite(n) || n < 0 || n > 1e12) bad(`Métrica inválida: ${key}.`);
    out[key] = n;
  }
  if (typeof input.model === 'string' && input.model.trim()) out.model = input.model.trim().slice(0, 80);
  return out;
}

function cleanRunFields(input, { requireStatus = false } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {
    summary: text(src.summary, 500),
    error: src.error === undefined || src.error === null ? null : text(src.error, 1000) || null,
    metrics: cleanMetrics(src.metrics),
    externalId: src.external_id === undefined || src.external_id === null || src.external_id === '' ? null : text(src.external_id, 120),
    trigger: src.trigger === undefined ? 'api' : text(src.trigger, 20),
  };
  if (!TRIGGERS.includes(out.trigger)) bad('Origem inválida: use ' + TRIGGERS.join(', ') + '.');
  if (src.status !== undefined || requireStatus) {
    if (!FINAL_STATUSES.includes(src.status)) bad('Status inválido: use success, failed ou cancelled.');
    out.status = src.status;
  }
  return out;
}

// Início e duração de uma execução reportada de uma vez (sem start/finish).
function resolveWindow(input, now = Date.now()) {
  const src = input && typeof input === 'object' ? input : {};
  const duration = intOrNull(src.duration_ms, 0, MAX_AGE_MS, 'duration_ms');
  let started = null;
  if (src.started_at !== undefined && src.started_at !== null && src.started_at !== '') {
    started = Date.parse(src.started_at);
    if (!Number.isFinite(started) || started > now + 60000 || now - started > MAX_AGE_MS) bad('started_at inválido: use data ISO 8601 dos últimos 7 dias.');
  }
  if (started === null) started = now - (duration ?? 0);
  const finished = Math.min(now, started + (duration ?? 0));
  return { startedAt: started, finishedAt: finished, durationMs: finished - started };
}

const time = v => (v ? new Date(v).getTime() : null);

/* Saúde: desativado > travado > executando > falhou > atrasado > saudável / sem execução.
   runs vem do mais recente para o mais antigo. Uma execução antiga que ficou "running" mas já foi
   sucedida por outra é ignorada (é lixo de uma execução abandonada, não um agente travado agora). */
function healthOf(agent, runs, now = Date.now()) {
  const finished = runs.filter(r => r.status !== 'running');
  const recent = finished.slice(0, 20);
  const lastRun = runs[0] || null;
  const lastFinished = finished[0] || null;
  const lastSuccess = finished.find(r => r.status === 'success') || null;
  const lastSuccessAt = lastSuccess ? (lastSuccess.finished_at || lastSuccess.started_at) : null;
  const base = {
    successRate: recent.length ? Math.round(100 * recent.filter(r => r.status === 'success').length / recent.length) : null,
    lastSuccessAt,
    nextExpectedAt: lastSuccessAt && agent.schedule_hours ? new Date(time(lastSuccessAt) + agent.schedule_hours * 3600000).toISOString() : null,
  };
  const out = (state, label, detail = '') => ({ state, label, detail, ...base });

  if (!agent.enabled) return out('desativado', 'Desativado');
  if (lastRun && lastRun.status === 'running') {
    const beat = time(lastRun.last_heartbeat_at) ?? time(lastRun.started_at);
    const idleMin = (now - beat) / 60000;
    if (idleMin > agent.stuck_minutes) return out('travado', 'Travado', `Em execução, sem sinal há ${Math.floor(idleMin)} min (limite ${agent.stuck_minutes}).`);
    return out('executando', 'Executando');
  }
  if (lastFinished && lastFinished.status === 'failed') return out('falhou', 'Falhou', lastFinished.error || lastFinished.summary || '');
  if (agent.schedule_hours) {
    const toleranceH = Math.max(1, agent.schedule_hours * 0.25);
    const ref = lastSuccessAt ? time(lastSuccessAt) : time(agent.created_at);
    const lateH = (now - ref) / 3600000 - agent.schedule_hours;
    if (lateH > toleranceH) {
      const since = lastSuccessAt ? 'Sem sucesso há' : 'Nunca executou; criado há';
      return out('atrasado', 'Atrasado', `${since} ${Math.floor((now - ref) / 3600000)} h (esperado a cada ${agent.schedule_hours} h).`);
    }
  }
  if (!lastFinished) return out('sem_execucao', 'Sem execução', 'Ainda não reportou nenhuma execução.');
  return out('saudavel', 'Saudável');
}

const ATTENTION = new Set(['travado', 'falhou', 'atrasado']);
function summarize(agents) {
  const by = {};
  for (const a of agents) by[a.health.state] = (by[a.health.state] || 0) + 1;
  return {
    total: agents.length,
    healthy: by.saudavel || 0,
    running: by.executando || 0,
    attention: agents.filter(a => ATTENTION.has(a.health.state)).length,
    idle: (by.sem_execucao || 0) + (by.desativado || 0),
    byState: by,
  };
}

module.exports = {
  AgentError, KINDS, RUN_STATUSES, FINAL_STATUSES, TRIGGERS, DEFAULT_STUCK_MINUTES,
  validateAgent, cleanMetrics, cleanRunFields, resolveWindow, healthOf, summarize,
};
