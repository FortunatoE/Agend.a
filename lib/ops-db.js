'use strict';
/* Persistência do módulo Automações (execuções, saúde, centros e status de e-mail). */

const AUTOMATIONS = {
  pesagens_pendentes: {
    key: 'pesagens_pendentes',
    name: 'Pesagens pendentes',
    description: 'Lista os tickets de pesagem abertos por centro e envia um e-mail semanal a cada unidade.',
    cadenceDays: 7, // execução esperada a cada 7 dias (+1 de tolerância)
  },
};
const EMAIL_STATUSES = ['aguardando', 'enviado', 'falhou', 'sem_destinatario'];
const EMAIL_RE = /^[^\s@<>,;]{1,64}@[^\s@<>,;]{1,255}\.[^\s@<>,;]{2,}$/;

async function ensureOps(sql) {
  const ready = await sql.query("SELECT to_regclass('public.ops_run_centers') IS NOT NULL AS ok");
  if (ready[0]?.ok) return;
  await sql.query(`CREATE TABLE IF NOT EXISTS ops_centers(
    code TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', emails TEXT[] NOT NULL DEFAULT '{}',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await sql.query(`CREATE TABLE IF NOT EXISTS ops_runs(
    id BIGSERIAL PRIMARY KEY, automation TEXT NOT NULL, trigger TEXT NOT NULL CHECK(trigger IN ('upload','api')),
    status TEXT NOT NULL CHECK(status IN ('success','failed')), source_name TEXT NOT NULL DEFAULT '',
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), finished_at TIMESTAMPTZ, duration_ms INTEGER,
    summary JSONB NOT NULL DEFAULT '{}', error TEXT, created_by INTEGER REFERENCES app_users(id) ON DELETE SET NULL)`);
  await sql.query('CREATE INDEX IF NOT EXISTS ops_runs_automation_idx ON ops_runs(automation,id DESC)');
  await sql.query(`CREATE TABLE IF NOT EXISTS ops_run_centers(
    run_id BIGINT NOT NULL REFERENCES ops_runs(id) ON DELETE CASCADE, center TEXT NOT NULL,
    open_count INTEGER NOT NULL, pending_count INTEGER NOT NULL, in_progress_count INTEGER NOT NULL,
    tickets JSONB NOT NULL DEFAULT '[]', email_status TEXT NOT NULL DEFAULT 'aguardando'
      CHECK(email_status IN ('aguardando','enviado','falhou','sem_destinatario')),
    email_detail TEXT, emailed_at TIMESTAMPTZ, PRIMARY KEY(run_id,center))`);
}

function cleanEmails(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : String(list || '').split(/[,;\s]+/)) {
    const e = String(raw).trim().toLowerCase();
    if (!e) continue;
    if (!EMAIL_RE.test(e)) throw new Error('E-mail inválido: ' + e.slice(0, 80));
    if (!out.includes(e)) out.push(e);
  }
  if (out.length > 20) throw new Error('No máximo 20 e-mails por centro.');
  return out;
}

async function listCenters(sql) {
  return sql.query('SELECT code,name,emails FROM ops_centers ORDER BY code');
}
async function saveCenters(sql, centers) {
  if (!Array.isArray(centers) || centers.length > 100) throw new Error('Lista de centros inválida.');
  const rows = centers.map(c => {
    const code = String(c?.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{2,10}$/.test(code)) throw new Error('Código de centro inválido: ' + String(c?.code || '').slice(0, 20));
    return { code, name: String(c?.name || '').trim().slice(0, 80), emails: cleanEmails(c?.emails) };
  });
  await sql.query(`INSERT INTO ops_centers(code,name,emails,updated_at)
    SELECT x.code,x.name,ARRAY(SELECT jsonb_array_elements_text(x.emails)),NOW()
    FROM jsonb_to_recordset($1::jsonb) AS x(code text,name text,emails jsonb)
    ON CONFLICT(code) DO UPDATE SET name=EXCLUDED.name,emails=EXCLUDED.emails,updated_at=NOW()`, [JSON.stringify(rows)]);
  return listCenters(sql);
}

async function recordSuccess(sql, { automation, trigger, sourceName, startedAt, userId, analysis, parsed }) {
  const durationMs = Date.now() - startedAt;
  const summary = {
    asOf: analysis.asOf, pendingAfterHours: analysis.pendingAfterHours, period: analysis.period,
    totals: analysis.totals, skippedRows: parsed.skipped,
  };
  const centers = analysis.centers.map(c => ({
    center: c.code, open_count: c.open, pending_count: c.pending, in_progress_count: c.inProgress, tickets: c.tickets,
  }));
  const rows = await sql.query(`WITH run AS (
      INSERT INTO ops_runs(automation,trigger,status,source_name,started_at,finished_at,duration_ms,summary,created_by)
      VALUES($1,$2,'success',$3,to_timestamp($4/1000.0),NOW(),$5,$6::jsonb,$7) RETURNING id)
    , ins AS (
      INSERT INTO ops_run_centers(run_id,center,open_count,pending_count,in_progress_count,tickets)
      SELECT run.id,x.center,x.open_count,x.pending_count,x.in_progress_count,x.tickets
      FROM run,jsonb_to_recordset($8::jsonb) AS x(center text,open_count int,pending_count int,in_progress_count int,tickets jsonb)
      RETURNING run_id)
    SELECT id FROM run`,
  [automation, trigger, String(sourceName || '').slice(0, 200), startedAt, durationMs, JSON.stringify(summary), userId || null, JSON.stringify(centers)]);
  return Number(rows[0].id);
}
async function recordFailure(sql, { automation, trigger, sourceName, startedAt, userId, error }) {
  const rows = await sql.query(`INSERT INTO ops_runs(automation,trigger,status,source_name,started_at,finished_at,duration_ms,error,created_by)
    VALUES($1,$2,'failed',$3,to_timestamp($4/1000.0),NOW(),$5,$6,$7) RETURNING id`,
  [automation, trigger, String(sourceName || '').slice(0, 200), startedAt, Date.now() - startedAt, String(error).slice(0, 500), userId || null]);
  return Number(rows[0].id);
}

// Saúde = última execução + se está dentro da cadência esperada.
function healthOf(meta, runs, now = Date.now()) {
  const last = runs[0];
  if (!last) return { state: 'sem_execucao', label: 'Nunca executada', detail: 'Nenhuma planilha foi processada ainda.' };
  const ageDays = (now - new Date(last.finished_at || last.started_at).getTime()) / 86400000;
  const recent = runs.slice(0, 10);
  const successRate = Math.round(100 * recent.filter(r => r.status === 'success').length / recent.length);
  if (last.status === 'failed') return { state: 'falhou', label: 'Última execução falhou', detail: last.error || '', successRate, ageDays };
  if (ageDays > meta.cadenceDays + 1) return { state: 'atrasada', label: 'Atrasada', detail: `Sem execução há ${Math.floor(ageDays)} dias (esperado a cada ${meta.cadenceDays}).`, successRate, ageDays };
  return { state: 'saudavel', label: 'Saudável', detail: '', successRate, ageDays };
}

async function overview(sql, now = Date.now()) {
  const [runs, centers] = await Promise.all([
    sql.query(`SELECT id,automation,trigger,status,source_name,started_at,finished_at,duration_ms,summary,error
      FROM ops_runs ORDER BY id DESC LIMIT 60`),
    listCenters(sql),
  ]);
  const automations = Object.values(AUTOMATIONS).map(meta => {
    const own = runs.filter(r => r.automation === meta.key);
    const lastOk = own.find(r => r.status === 'success');
    const next = lastOk ? new Date(new Date(lastOk.finished_at).getTime() + meta.cadenceDays * 86400000).toISOString() : null;
    return { ...meta, health: healthOf(meta, own, now), lastRun: own[0] || null, nextExpectedAt: next, recentRuns: own.slice(0, 10) };
  });
  return { automations, centers };
}

async function getRun(sql, which) {
  const rows = which === 'latest'
    ? await sql.query("SELECT * FROM ops_runs WHERE status='success' ORDER BY id DESC LIMIT 1")
    : await sql.query('SELECT * FROM ops_runs WHERE id=$1', [Number(which)]);
  const run = rows[0];
  if (!run) return null;
  const [results, centers] = await Promise.all([
    sql.query(`SELECT center,open_count,pending_count,in_progress_count,tickets,email_status,email_detail,emailed_at
      FROM ops_run_centers WHERE run_id=$1 ORDER BY center`, [run.id]),
    listCenters(sql),
  ]);
  const byCode = new Map(centers.map(c => [c.code, c]));
  return { run, centers: results.map(r => ({ ...r, name: byCode.get(r.center)?.name || '', emails: byCode.get(r.center)?.emails || [] })) };
}

async function setEmailStatus(sql, runId, center, status, detail) {
  if (!EMAIL_STATUSES.includes(status)) throw new Error('Status de e-mail inválido.');
  const rows = await sql.query(`UPDATE ops_run_centers SET email_status=$3,email_detail=$4,
    emailed_at=CASE WHEN $3='enviado' THEN NOW() ELSE emailed_at END
    WHERE run_id=$1 AND center=$2 RETURNING center`, [Number(runId), String(center).toUpperCase(), status, String(detail || '').slice(0, 300)]);
  if (!rows.length) throw new Error('Centro não encontrado nessa execução.');
}

module.exports = { AUTOMATIONS, ensureOps, listCenters, saveCenters, cleanEmails, recordSuccess, recordFailure, healthOf, overview, getRun, setEmailStatus };
