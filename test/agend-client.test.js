const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CLIENT = path.join(__dirname, '..', 'clients', 'agend-report.js');
const KEY = 'agk_' + 'k'.repeat(43);

// API de mentira: guarda as chamadas e responde como a real.
async function fakeApi(mode = 'ok') {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const action = new URL(req.url, 'http://x').searchParams.get('action');
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
      calls.push({ action, body, auth: req.headers.authorization, method: req.method });
      const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (mode === 'down') return json(503, { error: 'indisponível' });
      if (action === 'ping') return json(200, { ok: true, agent: { slug: 'meu-agente', name: 'Meu agente', enabled: true } });
      if (action === 'run-start') return json(200, { run: { id: 42, status: 'running' } });
      if (action === 'report') return json(200, { run: { id: 7, status: body.status }, duplicate: false });
      return json(200, { run: { id: 42, status: body.status || 'running' } });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { calls, url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(r => server.close(r)) };
}

function client(args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLIENT, ...args], { env: { ...process.env, AGEND_KEY: KEY, ...env } });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({ code, out, err }));
  });
}
const node = code => [process.execPath, '-e', code];

test('run: sucesso registra início e fim', async () => {
  const api = await fakeApi();
  const r = await client(['run', '--summary', 'rotina ok', '--trigger', 'schedule', '--external-id', 'x1', '--metrics', '{"cost_usd":0.02}', '--', ...node('console.log("feito")')], { AGEND_URL: api.url });
  await api.close();
  assert.equal(r.code, 0);
  assert.match(r.out, /feito/); // a saída da tarefa continua visível
  assert.deepEqual(api.calls.map(c => c.action), ['run-start', 'run-finish']);
  assert.equal(api.calls[0].auth, 'Bearer ' + KEY);
  assert.equal(api.calls[0].body.trigger, 'schedule');
  assert.equal(api.calls[0].body.external_id, 'x1');
  assert.equal(api.calls[1].body.run_id, 42);
  assert.equal(api.calls[1].body.status, 'success');
  assert.deepEqual(api.calls[1].body.metrics, { cost_usd: 0.02 });
});

test('run: falha do comando preserva o código e envia o erro', async () => {
  const api = await fakeApi();
  const r = await client(['run', '--heartbeat', '0', '--', ...node('console.error("API do ERP caiu"); process.exit(3)')], { AGEND_URL: api.url });
  await api.close();
  assert.equal(r.code, 3);
  assert.match(r.err, /API do ERP caiu/);
  const fin = api.calls.find(c => c.action === 'run-finish').body;
  assert.equal(fin.status, 'failed');
  assert.match(fin.error, /código de saída 3.*API do ERP caiu/);
});

test('run: painel fora do ar não derruba a tarefa', async () => {
  const api = await fakeApi('down');
  const r = await client(['run', '--', ...node('console.log("rodou"); process.exit(0)')], { AGEND_URL: api.url });
  await api.close();
  assert.equal(r.code, 0);
  assert.match(r.out, /rodou/);
  assert.match(r.err, /Não consegui registrar o início/);
  // Sem run.id, o fim vira um reporte único (com duração).
  assert.ok(api.calls.some(c => c.action === 'report' && c.body.status === 'success' && c.body.duration_ms >= 0));
});

test('run: endereço inexistente também não derruba a tarefa', async () => {
  const r = await client(['run', '--', ...node('process.exit(5)')], { AGEND_URL: 'http://127.0.0.1:9' });
  assert.equal(r.code, 5);
  assert.match(r.err, /Não consegui registrar/);
});

test('run: envia sinais de vida e lê métricas de arquivo', async () => {
  const api = await fakeApi();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agend-')), 'm.json');
  const script = `require('fs').writeFileSync(${JSON.stringify(file)}, JSON.stringify({tokens_in:900,tokens_out:100,model:'modelo-x'})); setTimeout(()=>{}, 2300)`;
  const r = await client(['run', '--heartbeat', '1', '--metrics-file', file, '--', ...node(script)], { AGEND_URL: api.url });
  await api.close();
  assert.equal(r.code, 0);
  assert.ok(api.calls.filter(c => c.action === 'run-heartbeat').length >= 1);
  assert.deepEqual(api.calls.find(c => c.action === 'run-finish').body.metrics, { tokens_in: 900, tokens_out: 100, model: 'modelo-x' });
});

test('run: comando inexistente vira falha', async () => {
  const api = await fakeApi();
  const r = await client(['run', '--heartbeat', '0', '--', 'comando-que-nao-existe-agend'], { AGEND_URL: api.url });
  await api.close();
  assert.equal(r.code, 127);
  assert.equal(api.calls.find(c => c.action === 'run-finish').body.status, 'failed');
});

test('report e ping', async () => {
  const api = await fakeApi();
  let r = await client(['report', '--status', 'failed', '--error', 'sem resposta', '--duration-ms', '1500', '--external-id', 'e1'], { AGEND_URL: api.url });
  assert.equal(r.code, 0);
  assert.match(r.out, /Registrada: execução 7 \(failed\)/);
  assert.deepEqual([api.calls[0].body.status, api.calls[0].body.duration_ms, api.calls[0].body.error], ['failed', 1500, 'sem resposta']);
  r = await client(['ping'], { AGEND_URL: api.url });
  assert.equal(r.code, 0);
  assert.match(r.out, /OK: Meu agente \(meu-agente\)/);
  assert.equal(api.calls[1].method, 'GET');
  await api.close();
});

test('configuração insegura ou ausente é recusada', async () => {
  let r = await client(['ping'], { AGEND_URL: '', AGEND_KEY: '' });
  assert.equal(r.code, 1);
  assert.match(r.err, /AGEND_URL e AGEND_KEY/);
  r = await client(['ping'], { AGEND_URL: 'http://exemplo.com' });
  assert.equal(r.code, 1);
  assert.match(r.err, /https/);
  r = await client(['report'], { AGEND_URL: 'http://127.0.0.1:9' });
  assert.match(r.err, /--status/);
  r = await client(['voar'], { AGEND_URL: 'http://127.0.0.1:9' });
  assert.match(r.err, /desconhecido/);
});
