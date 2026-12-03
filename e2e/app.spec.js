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

const agent = (o) => ({ id: 1, slug: 'resumo-diario', name: 'Resumo diário', kind: 'ai_agent', description: 'Resume a caixa de entrada', owner: 'Ana',
  schedule_hours: 24, stuck_minutes: 30, enabled: true, system: false, has_key: true, key_prefix: 'agk_AbCd', last_seen_at: null, created_at: '2026-12-01T00:00:00Z', ...o });
const run = (o) => ({ id: 10, status: 'success', trigger: 'schedule', external_id: null, started_at: '2026-12-03T08:00:00Z', finished_at: '2026-12-03T08:00:09Z',
  last_heartbeat_at: null, duration_ms: 9000, summary: '12 itens processados', error: null, metrics: { tokens_in: 1200, tokens_out: 300, cost_usd: 0.04, model: 'modelo-x' }, ...o });
const agents = [
  { ...agent({}), health: { state: 'saudavel', label: 'Saudável', detail: '', successRate: 100, nextExpectedAt: '2026-12-04T08:00:09Z' }, lastRun: run({}),
    recent: ['success', 'success'], usage7d: { runs: 7, cost_usd: 0.28, tokens: 10500 } },
  { ...agent({ id: 2, slug: 'sync-estoque', name: 'Sync de estoque', kind: 'flow', owner: '' }), health: { state: 'falhou', label: 'Falhou', detail: 'timeout na API X', successRate: 50, nextExpectedAt: null },
    lastRun: run({ id: 11, status: 'failed', error: 'timeout na API X', summary: '' }), recent: ['success', 'failed'], usage7d: { runs: 2, cost_usd: 0, tokens: 0 } },
];
const overview = { summary: { total: 2, healthy: 1, running: 0, attention: 1, idle: 0, byState: { saudavel: 1, falhou: 1 }, usage7d: { runs: 9, cost_usd: 0.28, tokens: 10500 } }, agents };

async function stub(page, user, seen = []) {
  await page.route('**/api/**', async route => {
    const u = new URL(route.request().url()), method = route.request().method(), action = u.searchParams.get('action');
    seen.push(method + ' ' + u.pathname + '?' + (action || ''));
    if (u.pathname === '/api/auth') {
      const login = method === 'POST' && JSON.parse(route.request().postData() || '{}').action === 'login';
      return route.fulfill({ json: { user: login ? user : null } });
    }
    if (u.pathname === '/api/agents') {
      if (action === 'overview') return route.fulfill({ json: overview });
      if (action === 'agent') return route.fulfill({ json: { agent: agent({ id: Number(u.searchParams.get('id')) }), health: agents[0].health, runs: [run({}), run({ id: 9, status: 'failed', error: 'sem resposta', summary: '' })] } });
      if (action === 'create') return route.fulfill({ status: 201, json: { agent: agent({ id: 3, slug: 'novo-agente', name: 'Novo agente' }), api_key: 'agk_' + 'A'.repeat(43) } });
    }
    if (u.pathname === '/api/ops') return route.fulfill({ json: { automations: [{ key: 'pesagens_pendentes', name: 'Pesagens pendentes', description: 'Lista os tickets abertos.', cadenceDays: 7, health: { state: 'sem_execucao', label: 'Nunca executada', detail: '' }, lastRun: null, nextExpectedAt: null, recentRuns: [] }], centers: [] } });
    if (u.pathname === '/api/users') return route.fulfill({ json: [{ ...admin, active: true }, { ...operator, active: true }] });
    return route.fulfill({ status: 404, json: { error: 'não simulado' } });
  });
}
async function login(page, name) {
  await page.getByLabel('Usuário').fill(name);
  await page.getByLabel('Senha').fill('senha-correta-123');
  await page.getByRole('button', { name: 'Entrar', exact: true }).click();
}

test('administrador: frota de agentes, detalhe, cadastro e navegação', async ({ page }) => {
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await stub(page, admin);
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: 'Entrar' })).toBeVisible();
  await login(page, 'admin');

  // Visão geral: KPIs e semáforo; o agente com problema vem primeiro.
  await expect(page.getByRole('heading', { name: 'Agentes', level: 1 })).toBeVisible();
  await expect(page.locator('.ag-kpi').filter({ hasText: 'precisam de atenção' })).toContainText('1');
  const rows = page.locator('#agents tr').filter({ has: page.locator('td') });
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Sync de estoque');
  await expect(rows.first()).toContainText('Falhou');
  await expect(rows.nth(1)).toContainText('Saudável');
  // O planner não existe mais.
  for (const gone of ['Meu dia', 'Kanban', 'Calendário', 'Rotinas', 'Workspaces', 'Nova atividade']) {
    await expect(page.getByRole('button', { name: gone })).toHaveCount(0);
  }

  // Detalhe: histórico com erro e uso, e instruções de integração.
  await page.getByRole('button', { name: 'Resumo diário' }).click();
  await expect(page.locator('#agents h2')).toContainText('Resumo diário');
  await expect(page.locator('#agents')).toContainText('sem resposta');
  await expect(page.locator('#agents')).toContainText('modelo-x');
  await expect(page.locator('#agents')).toContainText('agk_AbCd');
  await page.getByRole('button', { name: '← Agentes' }).first().click();

  // Cadastro: a chave aparece uma única vez, na tela do novo agente.
  await page.getByRole('button', { name: 'Novo agente' }).click();
  await page.getByLabel('Nome', { exact: true }).fill('Novo agente');
  await page.getByLabel('Identificador (não muda depois)').fill('novo-agente');
  await page.getByRole('button', { name: 'Criar agente' }).click();
  await expect(page.locator('.ag-secret')).toContainText('agk_' + 'A'.repeat(43));

  // Console de pesagens e demais telas continuam acessíveis.
  await page.getByRole('button', { name: 'Pesagens pendentes' }).click();
  await expect(page.getByRole('button', { name: 'Processar planilha' })).toBeVisible();
  await page.getByRole('button', { name: 'Acessos' }).click();
  await expect(page.locator('#users')).toContainText('Operador');
  await page.getByRole('button', { name: 'Minha conta' }).click();
  await expect(page.getByRole('button', { name: 'Trocar senha' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('usuário comum não vê Acessos nem opera agentes', async ({ page }) => {
  const errors = [], seen = [];
  page.on('pageerror', e => errors.push(e.message));
  await stub(page, operator, seen);
  await page.goto(origin);
  await login(page, 'op');
  await expect(page.locator('#agents')).toContainText('Somente administradores');
  await expect(page.getByRole('button', { name: 'Acessos' })).toBeHidden();
  expect(seen.some(s => s.includes('/api/agents'))).toBe(false); // nem chega a consultar a API
  expect(errors).toEqual([]);
});
