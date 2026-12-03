const { neon } = require('@neondatabase/serverless');
const crypto = require('crypto');

const database = () => neon(process.env.DATABASE_URL);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function passwordHash(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function verifyPassword(password, user) {
  const candidate = crypto.scryptSync(password, user.password_salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(user.password_hash, 'hex'));
}
function body(req) { return typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {}; }
function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map(v => { const i = v.indexOf('='); return [v.slice(0, i).trim(), decodeURIComponent(v.slice(i + 1))]; })); }
function publicUser(user) {
  if (!user) return null;
  return { id: user.id, username: user.username, name: user.name, is_admin: user.is_admin };
}

// Usuários e sessões. As colunas can_create/can_edit/can_delete vêm da versão anterior do app
// (planner) e permanecem apenas por compatibilidade com bancos existentes; nada mais as usa.
async function bootstrap(sql) {
  await sql`CREATE TABLE IF NOT EXISTS app_users (
    id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    password_salt TEXT NOT NULL, password_hash TEXT NOT NULL,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE, can_create BOOLEAN NOT NULL DEFAULT TRUE,
    can_edit BOOLEAN NOT NULL DEFAULT TRUE, can_delete BOOLEAN NOT NULL DEFAULT FALSE,
    active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS app_sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  const users = await sql.query('SELECT count(*)::int AS total FROM app_users');
  if (!users[0].total && process.env.ADMIN_INITIAL_PASSWORD) {
    const p = passwordHash(process.env.ADMIN_INITIAL_PASSWORD);
    await sql.query('INSERT INTO app_users (username,name,password_salt,password_hash,is_admin) VALUES ($1,$2,$3,$4,true)', ['emmanuel.fortunato', 'Emmanuel Fortunato', p.salt, p.hash]);
  }
}
async function session(req, sql = database()) {
  await bootstrap(sql);
  const token = cookies(req).agenda_session;
  if (!token) return { sql, user: null };
  const rows = await sql.query('SELECT u.* FROM app_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND u.active=true', [digest(token)]);
  return { sql, user: rows[0] || null };
}
function unauth(res) { return res.status(401).json({ error: 'Faça login para continuar.' }); }
function forbidden(res) { return res.status(403).json({ error: 'Seu perfil não tem esta permissão.' }); }
module.exports = { database, bootstrap, body, digest, passwordHash, verifyPassword, publicUser, session, unauth, forbidden };
