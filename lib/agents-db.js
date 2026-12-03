'use strict';
/* Persistência de agentes e execuções. Cada agente tem a própria chave de API (guardada só como hash). */
const crypto = require('crypto');
const { AgentError, healthOf, summarize, validateAgent, cleanRunFields, resolveWindow } = require('./agents-health');

const SYSTEM_AGENTS = [
  { slug: 'pesagens-pendentes', name: 'Pesagens pendentes', kind: 'flow', schedule_hours: 168, owner: '',
    description: 'Lista os tickets de pesagem abertos por centro e prepara o e-mail semanal de cada unidade.' },
];
const KEY_RE = /^agk_[A-Za-z0-9_-]{43}$/;
const hashKey = key => crypto.createHash('sha256').update(key).digest('hex');

async function ensureAgents(sql) {
  const ready = await sql.query("SELECT to_regclass('agent_runs') IS NOT NULL AS ok");
  if (ready[0]?.ok) return;
  // Um único bloco com lock: várias funções serverless podem chegar juntas no primeiro acesso.
  await sql.query(`DO $migration$
  BEGIN
    PERFORM pg_advisory_xact_lock(86124031);
    CREATE TABLE IF NOT EXISTS agents(
      id SERIAL PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('ai_agent','flow','script')),
      description TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '',
      schedule_hours INTEGER, stuck_minutes INTEGER NOT NULL DEFAULT 30,
      enabled BOOLEAN NOT NULL DEFAULT TRUE, system BOOLEAN NOT NULL DEFAULT FALSE,
      api_key_hash TEXT UNIQUE, key_prefix TEXT, last_seen_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS agent_runs(
      id BIGSERIAL PRIMARY KEY, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('running','success','failed','cancelled')),
      trigger TEXT NOT NULL DEFAULT 'api', external_id TEXT,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ, last_heartbeat_at TIMESTAMPTZ,
      duration_ms BIGINT, summary TEXT NOT NULL DEFAULT '', error TEXT, metrics JSONB NOT NULL DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS agent_runs_agent_idx ON agent_runs(agent_id,id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS agent_runs_external_idx ON agent_runs(agent_id,external_id) WHERE external_id IS NOT NULL;
  END
  $migration$`);
  for (const a of SYSTEM_AGENTS) {
    await sql.query(`INSERT INTO agents(slug,name,kind,description,owner,schedule_hours,system) VALUES($1,$2,$3,$4,$5,$6,TRUE)
      ON CONFLICT(slug) DO NOTHING`, [a.slug, a.name, a.kind, a.description, a.owner, a.schedule_hours]);
  }
}

function newKey() {
  const key = 'agk_' + crypto.randomBytes(32).toString('base64url');
  return { key, hash: hashKey(key), prefix: key.slice(0, 8) };
}

const publicAgent = a => ({
  id: Number(a.id), slug: a.slug, name: a.name, kind: a.kind, description: a.description, owner: a.owner,
  schedule_hours: a.schedule_hours, stuck_minutes: a.stuck_minutes, enabled: a.enabled, system: a.system,
  has_key: Boolean(a.api_key_hash), key_prefix: a.key_prefix, last_seen_at: a.last_seen_at, created_at: a.created_at,
});
const publicRun = r => ({
  id: Number(r.id), status: r.status, trigger: r.trigger, external_id: r.external_id, started_at: r.started_at,
  finished_at: r.finished_at, last_heartbeat_at: r.last_heartbeat_at, duration_ms: r.duration_ms == null ? null : Number(r.duration_ms),
  summary: r.summary, error: r.error, metrics: r.metrics || {},
});

async function createAgent(sql, input) {
  const v = validateAgent(input);
  const k = newKey();
  try {
    const rows = await sql.query(`INSERT INTO agents(slug,name,kind,description,owner,schedule_hours,stuck_minutes,api_key_hash,key_prefix)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [v.slug, v.name, v.kind, v.description, v.owner, v.schedule_hours, v.stuck_minutes, k.hash, k.prefix]);
    return { agent: publicAgent(rows[0]), api_key: k.key };
  } catch (error) {
    if (error.code === '23505') throw new AgentError(409, 'Já existe um agente com esse identificador.');
    throw error;
  }
}

async function updateAgent(sql, id, patch) {
  const v = validateAgent(patch, { partial: true });
  delete v.slug; // o identificador não muda: as integrações já configuradas dependem dele
  const current = (await sql.query('SELECT system FROM agents WHERE id=$1', [id]))[0];
  if (!current) throw new AgentError(404, 'Agente não encontrado.');
  if (current.system) delete v.kind;
  const cols = Object.keys(v);
  if (!cols.length) throw new AgentError(400, 'Nada para atualizar.');
  const sets = cols.map((c, i) => `${c}=$${i + 2}`).join(',');
  const rows = await sql.query(`UPDATE agents SET ${sets},updated_at=NOW() WHERE id=$1 RETURNING *`, [id, ...cols.map(c => v[c])]);
  return publicAgent(rows[0]);
}

async function rotateKey(sql, id) {
  const k = newKey();
  const rows = await sql.query('UPDATE agents SET api_key_hash=$2,key_prefix=$3,updated_at=NOW() WHERE id=$1 RETURNING *', [id, k.hash, k.prefix]);
  if (!rows.length) throw new AgentError(404, 'Agente não encontrado.');
  return { agent: publicAgent(rows[0]), api_key: k.key };
}

async function deleteAgent(sql, id) {
  const a = (await sql.query('SELECT system FROM agents WHERE id=$1', [id]))[0];
  if (!a) throw new AgentError(404, 'Agente não encontrado.');
  if (a.system) throw new AgentError(400, 'Agentes do sistema não podem ser excluídos; desative-os se necessário.');
  await sql.query('DELETE FROM agents WHERE id=$1', [id]);
}

// Autentica o agente pela chave e registra o "visto por último" na mesma instrução.
async function agentByKey(sql, key) {
  if (!KEY_RE.test(String(key || ''))) return null;
  const rows = await sql.query('UPDATE agents SET last_seen_at=NOW() WHERE api_key_hash=$1 RETURNING *', [hashKey(key)]);
  return rows[0] || null;
}

const SPARK = 20;
async function overview(sql, now = Date.now()) {
  const [agents, runs, usage] = await Promise.all([
    sql.query('SELECT * FROM agents ORDER BY enabled DESC,name'),
    sql.query(`SELECT * FROM (SELECT r.*,row_number() OVER (PARTITION BY agent_id ORDER BY id DESC) rn FROM agent_runs r) x WHERE rn<=${SPARK} ORDER BY id DESC`),
    sql.query(`SELECT agent_id,count(*)::int AS runs,
      COALESCE(sum((metrics->>'cost_usd')::numeric),0)::float AS cost_usd,
      COALESCE(sum(COALESCE((metrics->>'tokens_in')::numeric,0)+COALESCE((metrics->>'tokens_out')::numeric,0)),0)::float AS tokens
      FROM agent_runs WHERE started_at>NOW()-INTERVAL '7 days' GROUP BY agent_id`),
  ]);
  const byAgent = new Map(), use = new Map(usage.map(u => [Number(u.agent_id), u]));
  for (const r of runs) { const k = Number(r.agent_id); if (!byAgent.has(k)) byAgent.set(k, []); byAgent.get(k).push(r); }
  const list = agents.map(a => {
    const own = byAgent.get(a.id) || [], u = use.get(a.id) || {};
    return {
      ...publicAgent(a), health: healthOf(a, own, now), lastRun: own[0] ? publicRun(own[0]) : null,
      recent: own.map(r => r.status).reverse(),
      usage7d: { runs: u.runs || 0, cost_usd: u.cost_usd || 0, tokens: u.tokens || 0 },
    };
  });
  const usageTotals = list.reduce((t, a) => ({ cost_usd: t.cost_usd + a.usage7d.cost_usd, tokens: t.tokens + a.usage7d.tokens, runs: t.runs + a.usage7d.runs }), { cost_usd: 0, tokens: 0, runs: 0 });
  return { summary: { ...summarize(list), usage7d: usageTotals }, agents: list };
}

async function getAgent(sql, id, now = Date.now()) {
  const a = (await sql.query('SELECT * FROM agents WHERE id=$1', [id]))[0];
  if (!a) throw new AgentError(404, 'Agente não encontrado.');
  const runs = await sql.query('SELECT * FROM agent_runs WHERE agent_id=$1 ORDER BY id DESC LIMIT 50', [id]);
  return { agent: publicAgent(a), health: healthOf(a, runs, now), runs: runs.map(publicRun) };
}

/* ---- execuções reportadas pelo próprio agente ---- */
function assertEnabled(agent) { if (!agent.enabled) throw new AgentError(403, 'Este agente está desativado.'); }

async function startRun(sql, agent, input) {
  assertEnabled(agent);
  const f = cleanRunFields(input);
  const rows = await sql.query(`INSERT INTO agent_runs(agent_id,status,trigger,external_id,summary,last_heartbeat_at)
    VALUES($1,'running',$2,$3,$4,NOW())
    ON CONFLICT(agent_id,external_id) WHERE external_id IS NOT NULL DO UPDATE SET external_id=EXCLUDED.external_id
    RETURNING *`, [agent.id, f.trigger, f.externalId, f.summary]);
  return publicRun(rows[0]);
}

function runId(input) {
  const id = Number(input?.run_id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new AgentError(400, 'run_id inválido.');
  return id;
}

async function heartbeat(sql, agent, input) {
  assertEnabled(agent);
  const id = runId(input), summary = String(input?.summary ?? '').trim().slice(0, 500);
  const rows = await sql.query(`UPDATE agent_runs SET last_heartbeat_at=NOW(),summary=CASE WHEN $3<>'' THEN $3 ELSE summary END
    WHERE id=$1 AND agent_id=$2 AND status='running' RETURNING *`, [id, agent.id, summary]);
  if (!rows.length) throw new AgentError(409, 'Essa execução não existe ou já foi encerrada.');
  return publicRun(rows[0]);
}

async function finishRun(sql, agent, input) {
  assertEnabled(agent);
  const id = runId(input), f = cleanRunFields(input, { requireStatus: true });
  const rows = await sql.query(`UPDATE agent_runs SET status=$3,finished_at=NOW(),last_heartbeat_at=NOW(),
      duration_ms=(EXTRACT(EPOCH FROM (NOW()-started_at))*1000)::bigint,
      summary=CASE WHEN $4<>'' THEN $4 ELSE summary END,error=$5,metrics=metrics||$6::jsonb
    WHERE id=$1 AND agent_id=$2 AND status='running' RETURNING *`, [id, agent.id, f.status, f.summary, f.error, JSON.stringify(f.metrics)]);
  if (rows.length) return publicRun(rows[0]);
  const existing = (await sql.query('SELECT * FROM agent_runs WHERE id=$1 AND agent_id=$2', [id, agent.id]))[0];
  if (!existing) throw new AgentError(404, 'Execução não encontrada.');
  // Repetir o mesmo encerramento (retry de rede) é inofensivo; mudar o resultado não é.
  if (existing.status === f.status) return publicRun(existing);
  throw new AgentError(409, `Essa execução já foi encerrada como "${existing.status}".`);
}

async function reportRun(sql, agent, input, now = Date.now()) {
  assertEnabled(agent);
  const f = cleanRunFields(input, { requireStatus: true }), w = resolveWindow(input, now);
  const rows = await sql.query(`INSERT INTO agent_runs(agent_id,status,trigger,external_id,started_at,finished_at,last_heartbeat_at,duration_ms,summary,error,metrics)
    VALUES($1,$2,$3,$4,to_timestamp($5/1000.0),to_timestamp($6/1000.0),to_timestamp($6/1000.0),$7,$8,$9,$10::jsonb)
    ON CONFLICT(agent_id,external_id) WHERE external_id IS NOT NULL DO NOTHING RETURNING *`,
  [agent.id, f.status, f.trigger, f.externalId, w.startedAt, w.finishedAt, w.durationMs, f.summary, f.error, JSON.stringify(f.metrics)]);
  if (rows.length) return { run: publicRun(rows[0]), duplicate: false };
  const existing = (await sql.query('SELECT * FROM agent_runs WHERE agent_id=$1 AND external_id=$2', [agent.id, f.externalId]))[0];
  return { run: publicRun(existing), duplicate: true };
}

// Usado por automações internas (ex.: upload de pesagens) para aparecerem no painel de agentes.
async function recordSystemRun(sql, slug, { status, startedAt, summary = '', error = null, trigger = 'manual', metrics = {} }) {
  const a = (await sql.query('SELECT id FROM agents WHERE slug=$1', [slug]))[0];
  if (!a) return null;
  const w = resolveWindow({ started_at: new Date(startedAt).toISOString(), duration_ms: Date.now() - startedAt });
  const rows = await sql.query(`INSERT INTO agent_runs(agent_id,status,trigger,started_at,finished_at,last_heartbeat_at,duration_ms,summary,error,metrics)
    VALUES($1,$2,$3,to_timestamp($4/1000.0),to_timestamp($5/1000.0),to_timestamp($5/1000.0),$6,$7,$8,$9::jsonb) RETURNING id`,
  [a.id, status, trigger, w.startedAt, w.finishedAt, w.durationMs, String(summary).slice(0, 500), error ? String(error).slice(0, 1000) : null, JSON.stringify(metrics)]);
  return Number(rows[0].id);
}

module.exports = {
  SYSTEM_AGENTS, ensureAgents, createAgent, updateAgent, rotateKey, deleteAgent, agentByKey, overview, getAgent,
  startRun, heartbeat, finishRun, reportRun, recordSystemRun,
};
