#!/usr/bin/env node
'use strict';
/* Cliente de linha de comando do Agend.a para a VPS (ou qualquer máquina). Sem dependências; requer Node 18+.

   Variáveis de ambiente:
     AGEND_URL  endereço do app, ex.: https://agend-a.vercel.app
     AGEND_KEY  chave do agente (agk_...), gerada na tela Agentes

   Uso:
     agend-report.js run [opções] -- <comando> [args...]   executa e reporta início, sinais de vida e fim
     agend-report.js report --status success|failed|cancelled [opções]   reporta uma execução já concluída
     agend-report.js ping                                   testa a URL e a chave

   Opções: --summary TEXTO  --error TEXTO  --trigger schedule|manual|api|agent  --external-id ID
           --duration-ms N  --metrics '{"tokens_in":1,"cost_usd":0.01}'  --metrics-file CAMINHO.json
           --heartbeat SEGUNDOS (run, padrão 60; 0 desliga)

   Regra de ouro: o monitoramento nunca derruba a tarefa. Se o painel estiver fora do ar, o comando roda
   normalmente e o código de saída de `run` é sempre o do comando. */
const { spawn } = require('child_process');
const fs = require('fs');

const TAIL = 1500;
const HELP = `Uso:
  agend-report.js run [opções] -- <comando> [args...]
  agend-report.js report --status success|failed|cancelled [opções]
  agend-report.js ping
Opções: --summary --error --trigger --external-id --duration-ms --metrics JSON --metrics-file ARQ --heartbeat SEG
Ambiente: AGEND_URL (https://seu-app) e AGEND_KEY (chave agk_ do agente)
`;
const warn = msg => process.stderr.write('[agend-report] ' + msg + '\n');

function parseArgs(argv) {
  const cmd = argv[0], opts = {};
  let rest = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest = argv.slice(i + 1); break; }
    if (!a.startsWith('--')) throw new Error('Argumento inesperado: ' + a);
    const key = a.slice(2);
    const val = argv[++i];
    if (val === undefined) throw new Error('Falta o valor de ' + a);
    opts[key] = val;
  }
  return { cmd, opts, rest };
}

function config() {
  const base = String(process.env.AGEND_URL || '').trim().replace(/\/+$/, '');
  const key = String(process.env.AGEND_KEY || '').trim();
  if (!base || !key) throw new Error('Defina AGEND_URL e AGEND_KEY.');
  let u;
  try { u = new URL(base); } catch { throw new Error('AGEND_URL inválida: ' + base); }
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new Error('AGEND_URL deve usar https (a chave seria enviada sem criptografia).');
  return { base: u.origin + u.pathname.replace(/\/+$/, ''), key };
}

async function call(cfg, action, body, { method = 'POST', retries = 0 } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 800 * attempt));
    try {
      const res = await fetch(`${cfg.base}/api/agents?action=${action}`, {
        method, signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json' },
        body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json;
      last = new Error(json.error || 'HTTP ' + res.status);
      if (res.status < 500) throw Object.assign(last, { final: true }); // erro do cliente: repetir não ajuda
    } catch (e) { last = e; if (e.final) break; }
  }
  throw last;
}

function readMetrics(opts) {
  let metrics = {};
  if (opts['metrics-file']) {
    try { metrics = { ...metrics, ...JSON.parse(fs.readFileSync(opts['metrics-file'], 'utf8')) }; }
    catch (e) { if (e.code !== 'ENOENT') warn('Ignorando --metrics-file: ' + e.message); }
  }
  if (opts.metrics) {
    try { metrics = { ...metrics, ...JSON.parse(opts.metrics) }; } catch { warn('Ignorando --metrics: JSON inválido.'); }
  }
  return metrics;
}

async function run(cfg, opts, command) {
  if (!command.length) throw new Error('Informe o comando depois de "--".');
  const startedAt = Date.now();
  const common = { trigger: opts.trigger || 'schedule', external_id: opts['external-id'] };
  let runId = null;
  try { runId = (await call(cfg, 'run-start', { ...common, summary: opts.summary }, { retries: 1 })).run.id; }
  catch (e) { warn('Não consegui registrar o início (' + e.message + '). A tarefa roda mesmo assim.'); }

  let tail = '', stopping = null;
  const child = spawn(command[0], command.slice(1), { stdio: ['inherit', 'inherit', 'pipe'] });
  child.stderr.on('data', chunk => { process.stderr.write(chunk); tail = (tail + chunk.toString()).slice(-TAIL); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = sig; child.kill(sig); });

  const seconds = opts.heartbeat === undefined ? 60 : Number(opts.heartbeat);
  const timer = runId && seconds > 0
    ? setInterval(() => call(cfg, 'run-heartbeat', { run_id: runId }).catch(() => {}), seconds * 1000) : null;

  const { code, signal } = await new Promise(resolve => {
    child.on('error', e => { tail = e.message; resolve({ code: 127, signal: null }); });
    child.on('close', (c, s) => resolve({ code: c, signal: s }));
  });
  if (timer) clearInterval(timer);

  const status = stopping ? 'cancelled' : code === 0 ? 'success' : 'failed';
  const reason = signal ? 'encerrado pelo sinal ' + signal : 'código de saída ' + code;
  const body = {
    status, summary: opts.summary || (status === 'success' ? 'Concluído' : status === 'cancelled' ? 'Cancelado' : 'Falhou (' + reason + ')'),
    error: status === 'failed' ? (reason + (tail.trim() ? ': ' + tail.trim() : '')).slice(0, 1000) : undefined,
    metrics: readMetrics(opts),
  };
  try {
    if (runId) await call(cfg, 'run-finish', { run_id: runId, ...body }, { retries: 2 });
    else await call(cfg, 'report', { ...common, ...body, duration_ms: Date.now() - startedAt }, { retries: 2 });
  } catch (e) { warn('Não consegui registrar o fim da execução (' + e.message + ').'); }
  return code ?? 1;
}

async function main() {
  const { cmd, opts, rest } = parseArgs(process.argv.slice(2));
  if (!cmd || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  const cfg = config();
  if (cmd === 'run') return run(cfg, opts, rest);
  if (cmd === 'ping') {
    const r = await call(cfg, 'ping', undefined, { method: 'GET', retries: 1 });
    process.stdout.write(`OK: ${r.agent.name} (${r.agent.slug})${r.agent.enabled ? '' : ' — desativado'}\n`);
    return 0;
  }
  if (cmd === 'report') {
    if (!opts.status) throw new Error('Informe --status success|failed|cancelled.');
    const r = await call(cfg, 'report', {
      status: opts.status, summary: opts.summary, error: opts.error, trigger: opts.trigger || 'api', external_id: opts['external-id'],
      duration_ms: opts['duration-ms'] === undefined ? undefined : Number(opts['duration-ms']), metrics: readMetrics(opts),
    }, { retries: 2 });
    process.stdout.write(`${r.duplicate ? 'Já registrada' : 'Registrada'}: execução ${r.run.id} (${r.run.status})\n`);
    return 0;
  }
  throw new Error('Comando desconhecido: ' + cmd + ' (use run, report ou ping).');
}

main().then(code => { process.exitCode = code; }, e => { warn(e.message); process.exitCode = 1; });
