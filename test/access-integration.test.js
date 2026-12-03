'use strict';
/* Backend de acesso de ponta a ponta contra PostgreSQL: bootstrap, login, sessão, usuários. */
const test = require('node:test');
const assert = require('node:assert/strict');
const url = process.env.AGEND_TEST_DATABASE_URL;

function fakeRes() {
  return { code: 200, body: null, headers: {}, ended: false,
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; }, end() { this.ended = true; return this; } };
}

test('PostgreSQL: bootstrap, login, sessão e gestão de usuários', { skip: !url }, async () => {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || parsed.pathname !== '/agend_test') throw Error('Use apenas o banco local descartável agend_test.');
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  // Simula o driver Neon (template tag + .query) sobre a conexão local.
  const tag = (strings, ...values) => client.query(strings.reduce((q, s, i) => q + '$' + i + s), values).then(r => r.rows);
  const sql = Object.assign(tag, { query: (q, p) => client.query(q, p).then(r => r.rows) });
  const neonPath = require.resolve('@neondatabase/serverless');
  require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => sql } };
  process.env.DATABASE_URL = 'postgres://ignored';
  process.env.ADMIN_INITIAL_PASSWORD = 'senha-inicial-123';
  const auth = require('../api/auth'), users = require('../api/users');
  const call = async (handler, req) => { const res = fakeRes(); await handler({ headers: {}, query: {}, ...req }, res); return res; };
  const cookieOf = res => /agenda_session=([^;]+)/.exec(res.headers['Set-Cookie'])?.[1];
  const asCookie = token => ({ cookie: 'agenda_session=' + token });
  try {
    // Schema próprio: um erro UNIQUE (usuário duplicado) abortaria uma transação única e o teste
    // não deve interferir nas demais suítes que usam o mesmo banco.
    await sql.query('DROP SCHEMA IF EXISTS access_test CASCADE');
    await sql.query('CREATE SCHEMA access_test');
    await sql.query('SET search_path TO access_test');
    // Sem sessão.
    let res = await call(auth, { method: 'GET' });
    assert.equal(res.code, 200);
    assert.equal(res.body.user, null);
    assert.equal((await call(users, { method: 'GET' })).code, 401);

    // O primeiro acesso cria o administrador inicial; senha errada é recusada.
    res = await call(auth, { method: 'POST', body: { action: 'login', username: 'emmanuel.fortunato', password: 'errada' } });
    assert.equal(res.code, 401);
    res = await call(auth, { method: 'POST', body: { action: 'login', username: 'emmanuel.fortunato', password: 'senha-inicial-123' } });
    assert.equal(res.code, 200);
    assert.deepEqual(Object.keys(res.body.user).sort(), ['id', 'is_admin', 'name', 'username']);
    assert.equal(res.body.user.is_admin, true);
    const admin = res.body.user, adminToken = cookieOf(res);
    assert.ok(adminToken);

    // Usuários: criar, validar e impedir duplicados.
    const post = body => call(users, { method: 'POST', headers: asCookie(adminToken), body });
    assert.equal((await post({ name: 'Ana', username: 'ana', password: 'curta' })).code, 400);
    assert.equal((await post({ name: 'Ana', username: 'Ana Maria', password: 'senha-da-ana-1' })).code, 400);
    res = await post({ name: 'Ana', username: 'ANA', password: 'senha-da-ana-1' });
    assert.equal(res.code, 201);
    assert.equal(res.body.username, 'ana');
    assert.equal(res.body.is_admin, false);
    const ana = res.body;
    assert.equal((await post({ name: 'Ana 2', username: 'ana', password: 'senha-da-ana-1' })).code, 409);

    // Usuário comum entra, mas não acessa a gestão de usuários.
    res = await call(auth, { method: 'POST', body: { action: 'login', username: 'ana', password: 'senha-da-ana-1' } });
    assert.equal(res.code, 200);
    const anaToken = cookieOf(res);
    assert.equal((await call(users, { method: 'GET', headers: asCookie(anaToken) })).code, 403);

    // O administrador não pode se rebaixar nem se desativar.
    const patch = body => call(users, { method: 'PATCH', headers: asCookie(adminToken), body });
    assert.equal((await patch({ id: admin.id, is_admin: false })).code, 400);
    assert.equal((await patch({ id: admin.id, active: false })).code, 400);
    assert.equal((await patch({ id: 999999, active: false })).code, 404);
    assert.equal((await patch({ id: ana.id, password: 'curta' })).code, 400);

    // Promover mantém a senha; redefinir senha derruba as sessões do usuário.
    assert.equal((await patch({ id: ana.id, is_admin: true })).code, 200);
    assert.equal((await call(users, { method: 'GET', headers: asCookie(anaToken) })).code, 200);
    assert.equal((await patch({ id: ana.id, is_admin: false, password: 'nova-senha-da-ana' })).code, 200);
    assert.equal((await call(users, { method: 'GET', headers: asCookie(anaToken) })).code, 401);
    assert.equal((await call(auth, { method: 'POST', body: { action: 'login', username: 'ana', password: 'senha-da-ana-1' } })).code, 401);
    res = await call(auth, { method: 'POST', body: { action: 'login', username: 'ana', password: 'nova-senha-da-ana' } });
    assert.equal(res.code, 200);

    // Desativar impede novo login.
    assert.equal((await patch({ id: ana.id, active: false })).code, 200);
    assert.equal((await call(auth, { method: 'POST', body: { action: 'login', username: 'ana', password: 'nova-senha-da-ana' } })).code, 401);
    res = await call(users, { method: 'GET', headers: asCookie(adminToken) });
    assert.equal(res.body.find(u => u.id === ana.id).active, false);

    // Troca de senha: exige a atual e encerra as sessões.
    const change = (current_password, new_password) => call(auth, { method: 'POST', headers: asCookie(adminToken), body: { action: 'change_password', current_password, new_password } });
    assert.equal((await change('errada', 'outra-senha-longa')).code, 401);
    assert.equal((await change('senha-inicial-123', 'curta')).code, 400);
    assert.equal((await change('senha-inicial-123', 'outra-senha-longa')).code, 200);
    assert.equal((await call(users, { method: 'GET', headers: asCookie(adminToken) })).code, 401);

    // Logout limpa o cookie.
    res = await call(auth, { method: 'POST', body: { action: 'logout' } });
    assert.match(res.headers['Set-Cookie'], /Max-Age=0/);
  } finally {
    await sql.query('SET search_path TO public').catch(() => {});
    await sql.query('DROP SCHEMA IF EXISTS access_test CASCADE').catch(() => {});
    await client.end();
  }
});
