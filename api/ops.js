const crypto = require('crypto');
const { database, session, bootstrap, body, unauth, forbidden } = require('./_core');
const { readRows, MAX_FILE } = require('../lib/ops-xlsx');
const { parseTickets, analyze, DEFAULT_PENDING_HOURS } = require('../lib/ops-pesagens');
const { buildEmail } = require('../lib/ops-email');
const db = require('../lib/ops-db');
const agents = require('../lib/agents-db');

const AUTOMATION = 'pesagens_pendentes';
const AGENT_SLUG = 'pesagens-pendentes';

// Espelha a execução no painel de agentes. Nunca deve derrubar o upload.
async function mirrorRun(sql, run) {
  try { await agents.ensureAgents(sql); await agents.recordSystemRun(sql, AGENT_SLUG, run); } catch (error) { console.error('ops/agents', error.message); }
}
// Ações que o Power Automate (ou outro robô) pode chamar com OPS_API_TOKEN.
const TOKEN_ACTIONS = new Set(['pesagens-upload', 'report', 'email-status']);
const digest = v => crypto.createHash('sha256').update(String(v)).digest();

function tokenOk(req) {
  const secret = process.env.OPS_API_TOKEN, header = req.headers.authorization;
  if (typeof secret !== 'string' || secret.length < 32 || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return crypto.timingSafeEqual(digest(header.slice(7)), digest(secret));
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// Aceita o XLSX cru (application/octet-stream ou o tipo OOXML) ou JSON {filename, content_base64}.
async function readUpload(req) {
  let raw = req.body;
  if (raw === undefined || raw === null || (typeof raw === 'object' && !Buffer.isBuffer(raw) && !Object.keys(raw).length)) {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_FILE * 1.4) throw new HttpError(413, 'Arquivo acima do limite de 4 MB.');
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > MAX_FILE * 1.4) throw new HttpError(413, 'Arquivo acima do limite de 4 MB.'); chunks.push(chunk); }
    raw = Buffer.concat(chunks);
  }
  let filename = String(req.query?.filename || '');
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { throw new HttpError(400, 'Corpo da requisição inválido.'); } }
  if (Buffer.isBuffer(raw)) {
    if (raw[0] === 0x7b) { try { raw = JSON.parse(raw.toString('utf8')); } catch { /* segue como binário */ } }
  }
  if (Buffer.isBuffer(raw)) return { buffer: raw, filename };
  const b64 = raw?.content_base64 ?? raw?.file ?? raw?.$content;
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/=\s_-]+$/.test(b64)) throw new HttpError(400, 'Envie o XLSX como corpo binário ou JSON com "content_base64".');
  if (b64.length > MAX_FILE * 1.4) throw new HttpError(413, 'Arquivo acima do limite de 4 MB.');
  return { buffer: Buffer.from(b64.replace(/\s/g, ''), 'base64'), filename: filename || String(raw.filename || raw.name || '') };
}

function pendingHours(req) {
  const n = Number(req.query?.pending_after_hours ?? DEFAULT_PENDING_HOURS);
  if (!Number.isFinite(n) || n < 1 || n > 720) throw new HttpError(400, 'pending_after_hours deve estar entre 1 e 720.');
  return Math.round(n);
}

async function upload(req, res, sql, actor) {
  const startedAt = Date.now();
  const trigger = actor.user ? 'upload' : 'api';
  const hours = pendingHours(req);
  let file = { filename: '' };
  try {
    file = await readUpload(req);
    const rows = await readRows(file.buffer);
    const parsed = parseTickets(rows);
    const known = (await db.listCenters(sql)).map(c => c.code);
    const analysis = analyze(parsed.tickets, { pendingAfterHours: hours, knownCenters: known });
    const runId = await db.recordSuccess(sql, { automation: AUTOMATION, trigger, sourceName: file.filename, startedAt, userId: actor.user?.id, analysis, parsed });
    await mirrorRun(sql, {
      status: 'success', startedAt, trigger: trigger === 'api' ? 'api' : 'upload',
      summary: `${analysis.totals.open} abertos, ${analysis.totals.pending} pendentes em ${analysis.centers.length} centros` + (file.filename ? ` · ${file.filename}` : ''),
      metrics: { items: analysis.totals.tickets },
    });
    return res.status(200).json({
      run_id: runId, as_of: new Date(analysis.asOf).toISOString(), pending_after_hours: hours, totals: analysis.totals,
      centers: analysis.centers.map(c => ({ center: c.code, open: c.open, pending: c.pending, in_progress: c.inProgress })),
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // Falhas de leitura/validação do arquivo entram no histórico de saúde.
    await db.recordFailure(sql, { automation: AUTOMATION, trigger, sourceName: file.filename, startedAt, userId: actor.user?.id, error: error.message }).catch(() => {});
    await mirrorRun(sql, { status: 'failed', startedAt, trigger: trigger === 'api' ? 'api' : 'upload', summary: file.filename || '', error: error.message });
    return res.status(422).json({ error: error.message });
  }
}

async function report(req, res, sql) {
  const which = String(req.query?.run || 'latest');
  if (which !== 'latest' && !/^\d{1,12}$/.test(which)) throw new HttpError(400, 'Parâmetro run inválido.');
  const found = await db.getRun(sql, which);
  if (!found) throw new HttpError(404, 'Nenhuma execução encontrada. Envie uma planilha primeiro.');
  const { run, centers } = found;
  const summary = run.summary || {};
  const analysis = { asOf: summary.asOf, pendingAfterHours: summary.pendingAfterHours };
  const appUrl = process.env.OPS_APP_URL || '';
  const out = centers.map(c => {
    const view = { code: c.center, open: c.open_count, tickets: c.tickets };
    const mail = buildEmail(view, analysis, { appUrl });
    const status = c.emails.length ? c.email_status : 'sem_destinatario';
    return {
      center: c.center, name: c.name, to: c.emails.join(';'), emails: c.emails,
      open: c.open_count, pending: c.pending_count, in_progress: c.in_progress_count,
      subject: mail.subject, html: mail.html, text: mail.text,
      email_status: status, send: c.emails.length > 0 && c.email_status !== 'enviado',
    };
  });
  return res.status(200).json({
    run_id: Number(run.id), generated_at: run.finished_at, as_of: new Date(summary.asOf).toISOString(),
    pending_after_hours: summary.pendingAfterHours, totals: summary.totals, centers: out,
  });
}

module.exports = async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const action = String(req.query?.action || 'overview');
    const viaToken = tokenOk(req);
    let sql, user = null;
    if (viaToken) {
      if (!TOKEN_ACTIONS.has(action)) return forbidden(res);
      sql = database(); await bootstrap(sql);
    } else {
      ({ sql, user } = await session(req));
      if (!user) return unauth(res);
      if (!user.is_admin) return forbidden(res);
    }
    await db.ensureOps(sql);
    const method = req.method;

    if (action === 'overview' && method === 'GET') return res.status(200).json(await db.overview(sql));
    if (action === 'run' && method === 'GET') {
      const id = String(req.query?.id || 'latest');
      if (id !== 'latest' && !/^\d{1,12}$/.test(id)) throw new HttpError(400, 'Parâmetro id inválido.');
      const found = await db.getRun(sql, id);
      if (!found) throw new HttpError(404, 'Execução não encontrada.');
      return res.status(200).json(found);
    }
    if (action === 'report' && method === 'GET') return await report(req, res, sql);
    if (action === 'pesagens-upload' && method === 'POST') return await upload(req, res, sql, { user });
    if (action === 'centers' && method === 'PUT') {
      return res.status(200).json({ centers: await db.saveCenters(sql, body(req).centers) });
    }
    if (action === 'email-status' && method === 'POST') {
      const b = body(req);
      if (!/^\d{1,12}$/.test(String(b.run_id))) throw new HttpError(400, 'run_id inválido.');
      await db.setEmailStatus(sql, b.run_id, b.center, b.status, b.detail);
      return res.status(200).json({ ok: true });
    }
    return res.status(404).json({ error: 'Ação não encontrada.' });
  } catch (error) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    if (/inválid|Lista de centros|No máximo/.test(error.message || '')) return res.status(400).json({ error: error.message });
    if (/^Centro não encontrado/.test(error.message || '')) return res.status(404).json({ error: error.message });
    console.error('ops', error);
    return res.status(500).json({ error: 'Falha ao processar a solicitação.' });
  }
};
