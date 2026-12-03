'use strict';
const { test, expect } = require('@playwright/test');
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const root = path.join(__dirname, '..', 'dist');
let server, origin;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname;
    const file = path.join(root, name === '/' ? 'index.html' : name.slice(1));
    if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
    const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404).end(); return; }
      res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
      res.end(data);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(async () => { await new Promise(resolve => server.close(resolve)); });

const admin = { id: 1, name: 'Admin', username: 'admin', is_admin: true };
const operator = { id: 2, name: 'Operador', username: 'op', is_admin: false };
const overview = {
  centers: [],
  automations: [{
    key: 'pesagens_pendentes', name: 'Pesagens pendentes', description: 'Lista os tickets abertos por centro.', cadenceDays: 7,
    health: { state: 'sem_execucao', label: 'Nunca executada', detail: '' }, lastRun: null, nextExpectedAt: null, recentRuns: [],
  }],
};

async function stub(page, user) {
  await page.route('**/api/**', async route => {
    const u = new URL(route.request().url());
    const method = route.request().method();
    if (u.pathname === '/api/auth') {
      const login = method === 'POST' && JSON.parse(route.request().postData() || '{}').action === 'login';
      return route.fulfill({ json: { user: login ? user : null } });
    }
    if (u.pathname === '/api/ops') return route.fulfill({ json: overview });
    if (u.pathname === '/api/users') return route.fulfill({ json: [{ ...admin, active: true }, { ...operator, active: true }] });
    return route.fulfill({ status: 404, json: { error: 'não simulado' } });
  });
}

test('administrador: login, automações, acessos e navegação', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await stub(page, admin);
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: 'Entrar' })).toBeVisible();
  await page.getByLabel('Usuário').fill('admin');
  await page.getByLabel('Senha').fill('senha-correta-123');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Automações', level: 1 })).toBeVisible();
  await expect(page.locator('#ops')).toContainText('Pesagens pendentes');
  await expect(page.locator('#ops')).toContainText('Sem execução');
  await expect(page.getByRole('button', { name: 'Processar planilha' })).toBeVisible();
  // O planner não existe mais.
  for (const gone of ['Meu dia', 'Kanban', 'Calendário', 'Rotinas', 'Workspaces', 'Nova atividade']) {
    await expect(page.getByRole('button', { name: gone })).toHaveCount(0);
  }

  await page.getByRole('button', { name: 'Acessos' }).click();
  await expect(page.locator('#users tbody tr, #users .table tr')).toHaveCount(3);
  await expect(page.locator('#users')).toContainText('Operador');
  await page.getByRole('button', { name: 'Minha conta' }).click();
  await expect(page.getByRole('button', { name: 'Trocar senha' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('usuário comum não vê Acessos nem opera automações', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await stub(page, operator);
  await page.goto(origin);
  await page.getByLabel('Usuário').fill('op');
  await page.getByLabel('Senha').fill('senha-correta-123');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(page.locator('#ops')).toContainText('Somente administradores');
  await expect(page.getByRole('button', { name: 'Acessos' })).toBeHidden();
  expect(errors).toEqual([]);
});
