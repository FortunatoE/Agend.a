const { database, session, body, unauth, forbidden } = require('./_core');
const { AgentError } = require('../lib/agents-health');
const db = require('../lib/agents-db');

// Ações que o próprio agente chama com a sua chave (Authorization: Bearer agk_...).
const AGENT_ACTIONS = new Set(['ping', 'run-start', 'run-heartbeat', 'run-finish', 'report']);

const agentId = req => {
  const id = Number(req.query?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new AgentError(400, 'Parâmetro id inválido.');
  return id;
};

async function asAgent(req, res, action) {
  if (!AGENT_ACTIONS.has(action)) return forbidden(res);
  const sql = database();
  await db.ensureAgents(sql);
  const agent = await db.agentByKey(sql, String(req.headers.authorization).slice(7));
  if (!agent) return res.status(401).json({ error: 'Chave de agente inválida.' });
  const need = method => { if (req.method !== method) throw new AgentError(405, `Use ${method} nesta ação.`); };
  const data = () => body(req);
  if (action === 'ping') {
    return res.status(200).json({ ok: true, agent: { slug: agent.slug, name: agent.name, enabled: agent.enabled } });
  }
  need('POST');
  if (action === 'run-start') return res.status(200).json({ run: await db.startRun(sql, agent, data()) });
  if (action === 'run-heartbeat') return res.status(200).json({ run: await db.heartbeat(sql, agent, data()) });
  if (action === 'run-finish') return res.status(200).json({ run: await db.finishRun(sql, agent, data()) });
  return res.status(200).json(await db.reportRun(sql, agent, data()));
}

module.exports = async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const action = String(req.query?.action || 'overview');
    const header = req.headers.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer agk_')) return await asAgent(req, res, action);

    const { sql, user } = await session(req);
    if (!user) return unauth(res);
    if (!user.is_admin) return forbidden(res);
    await db.ensureAgents(sql);
    const m = req.method;

    if (action === 'overview' && m === 'GET') return res.status(200).json(await db.overview(sql));
    if (action === 'agent' && m === 'GET') return res.status(200).json(await db.getAgent(sql, agentId(req)));
    if (action === 'create' && m === 'POST') return res.status(201).json(await db.createAgent(sql, body(req)));
    if (action === 'update' && m === 'PATCH') return res.status(200).json({ agent: await db.updateAgent(sql, agentId(req), body(req)) });
    if (action === 'rotate-key' && m === 'POST') return res.status(200).json(await db.rotateKey(sql, agentId(req)));
    if (action === 'delete' && m === 'DELETE') { await db.deleteAgent(sql, agentId(req)); return res.status(200).json({ ok: true }); }
    return res.status(404).json({ error: 'Ação não encontrada.' });
  } catch (error) {
    if (error instanceof AgentError) return res.status(error.status).json({ error: error.message });
    console.error('agents', error);
    return res.status(500).json({ error: 'Falha ao processar a solicitação.' });
  }
};
