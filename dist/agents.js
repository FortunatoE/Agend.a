/* Agentes: visão geral da frota (semáforo), detalhe, cadastro e integração. Somente administradores. */
(() => {
  const { el, api, toast } = App;
  const STATE = {
    saudavel: ['Saudável', 'ag-ok'], executando: ['Executando', 'ag-run'], falhou: ['Falhou', 'ag-bad'], atrasado: ['Atrasado', 'ag-warn'],
    travado: ['Travado', 'ag-bad'], sem_execucao: ['Sem execução', 'ag-idle'], desativado: ['Desativado', 'ag-idle'],
  };
  const ORDER = ['travado', 'falhou', 'atrasado', 'executando', 'sem_execucao', 'saudavel', 'desativado'];
  const RUN = { success: ['Sucesso', 'ag-ok'], failed: ['Falhou', 'ag-bad'], cancelled: ['Cancelada', 'ag-idle'], running: ['Em execução', 'ag-run'] };
  const KINDS = { ai_agent: 'Agente de IA', flow: 'Fluxo (Power Automate)', script: 'Script' };
  const dt = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  const usd = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
  const num = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });

  let host = null, data = null, selected = null, secret = null, busy = false;

  const when = v => (v ? dt.format(new Date(v)) : '—');
  function ago(v) {
    if (!v) return '—';
    const min = Math.max(0, Math.round((Date.now() - new Date(v).getTime()) / 60000));
    if (min < 1) return 'agora';
    if (min < 60) return 'há ' + min + ' min';
    if (min < 2880) return 'há ' + Math.round(min / 60) + ' h';
    return 'há ' + Math.round(min / 1440) + ' d';
  }
  const dur = ms => (ms == null ? '—' : ms < 1000 ? ms + ' ms' : ms < 60000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms / 60000) + ' min');
  const badge = (map, key) => { const [label, cls] = map[key] || [key, 'ag-idle']; return el('span', label, 'ag-badge ' + cls); };

  function injectStyle() {
    if (document.getElementById('agStyle')) return;
    const s = el('style'); s.id = 'agStyle';
    s.textContent = `.ag-kpis{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-top:15px}
.ag-kpi{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;box-shadow:var(--shadow)}
.ag-kpi b{display:block;font-size:26px;letter-spacing:-.5px}.ag-kpi span{font-size:12px;color:var(--muted)}.ag-kpi.ag-attn b{color:var(--red)}
.ag-badge{display:inline-block;white-space:nowrap;padding:2px 10px;border-radius:99px;font-size:12px;font-weight:700}
.ag-ok{background:#dff3e6;color:#1d6b3f}.ag-run{background:#dbe9f9;color:#1d4f8a}.ag-warn{background:#fdeccd;color:#8a5a0f}.ag-bad{background:#f8dcd9;color:#a23730}.ag-idle{background:var(--soft);color:var(--muted)}
:root[data-theme="dark"] .ag-ok{background:#1c3a29;color:#8fe0ae}:root[data-theme="dark"] .ag-run{background:#1b3250;color:#9cc4f2}:root[data-theme="dark"] .ag-warn{background:#44331a;color:#f4b664}:root[data-theme="dark"] .ag-bad{background:#4a2421;color:#fc9a93}
.ag-spark{display:inline-flex;gap:2px;align-items:flex-end}.ag-spark i{display:block;width:6px;height:16px;border-radius:2px;background:var(--line)}
.ag-spark i.success{background:#3fa56a}.ag-spark i.failed{background:var(--red)}.ag-spark i.running{background:#4a8fd8}.ag-spark i.cancelled{background:var(--muted)}
.ag-link{background:none;border:0;padding:0;color:var(--ink);font-weight:700;text-align:left;font-size:14px;text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:3px}
.ag-muted{color:var(--muted);font-size:12px}.ag-top{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.ag-code{background:var(--soft);padding:10px 12px;border-radius:8px;font-family:ui-monospace,monospace;font-size:12px;overflow-x:auto;white-space:pre-wrap;word-break:break-all;margin:8px 0}
.ag-secret{border:2px solid var(--green)}.ag-form{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}
.ag-check{display:flex;gap:8px;align-items:center;margin-top:26px}.ag-check input{width:auto;margin:0}
.ag-danger{color:var(--red)}.ag-cell{max-width:340px;overflow-wrap:anywhere}`;
    document.head.append(s);
  }

  const btn = (label, fn, cls = 'plain') => { const b = el('button', label, cls); b.type = 'button'; b.onclick = fn; return b; };
  async function guarded(fn) {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (e) { toast(e.message, 'error'); } finally { busy = false; }
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('Copiado.', 'success'); } catch { toast('Não foi possível copiar; selecione e copie manualmente.', 'error'); }
  }

  /* ---------- visão geral ---------- */
  function kpi(value, label, cls) { const k = el('div', undefined, 'ag-kpi ' + (cls || '')); k.append(el('b', value), el('span', label)); return k; }

  function overviewView() {
    const s = data.summary, wrap = el('div');
    const top = el('div', undefined, 'ag-top');
    top.append(el('p', 'Todos os agentes e automações que reportam execuções para a plataforma.', 'sub'), btn('Novo agente', () => formView(), 'primary'));
    const kpis = el('div', undefined, 'ag-kpis');
    kpis.append(kpi(s.total, 'agentes'), kpi(s.healthy, 'saudáveis'), kpi(s.attention, 'precisam de atenção', s.attention ? 'ag-attn' : ''),
      kpi(s.running, 'executando agora'), kpi(usd.format(s.usage7d.cost_usd), 'custo em 7 dias · ' + num.format(s.usage7d.tokens) + ' tokens'));
    wrap.append(top, kpis);

    const panel = el('div', undefined, 'panel');
    const agents = [...data.agents].sort((a, b) => ORDER.indexOf(a.health.state) - ORDER.indexOf(b.health.state) || a.name.localeCompare(b.name));
    if (!agents.length) { panel.append(el('p', 'Nenhum agente cadastrado.', 'sub')); wrap.append(panel); return wrap; }
    const t = el('table', undefined, 'table'), hr = el('tr');
    ['Agente', 'Estado', 'Última execução', 'Histórico', 'Sucesso', '7 dias', 'Próxima até'].forEach(h => hr.append(el('th', h)));
    t.append(hr);
    for (const a of agents) {
      const tr = el('tr'), name = el('td');
      name.append(btn(a.name, () => open(a.id), 'ag-link'), el('div', KINDS[a.kind] + (a.owner ? ' · ' + a.owner : ''), 'ag-muted'));
      const st = el('td'); st.append(badge(STATE, a.health.state));
      if (a.health.detail) st.append(el('div', a.health.detail, 'ag-muted ag-cell'));
      const last = el('td', undefined, 'ag-cell');
      if (a.lastRun) { last.append(badge(RUN, a.lastRun.status), el('div', ago(a.lastRun.finished_at || a.lastRun.started_at) + ' · ' + dur(a.lastRun.duration_ms), 'ag-muted')); if (a.lastRun.summary) last.append(el('div', a.lastRun.summary, 'ag-muted')); }
      else last.append(el('span', '—'));
      const spark = el('td'), sp = el('span', undefined, 'ag-spark');
      a.recent.forEach(r => { const i = el('i', undefined, r); i.title = RUN[r]?.[0] || r; sp.append(i); });
      spark.append(sp);
      tr.append(name, st, last, spark, el('td', a.health.successRate == null ? '—' : a.health.successRate + '%'),
        el('td', a.usage7d.runs + ' exec.' + (a.usage7d.cost_usd ? ' · ' + usd.format(a.usage7d.cost_usd) : '')), el('td', a.health.nextExpectedAt ? when(a.health.nextExpectedAt) : '—'));
      t.append(tr);
    }
    const scroll = el('div', undefined, 'table-wrap'); scroll.append(t); panel.append(scroll); wrap.append(panel);
    return wrap;
  }

  /* ---------- cadastro ---------- */
  function field(label, input) { const l = el('label', label); l.append(input); return l; }
  function formView(agent) {
    const editing = Boolean(agent);
    const wrap = el('div');
    wrap.append(btn('← Agentes', () => { selected = null; draw(false); }));
    const form = el('form', undefined, 'panel');
    form.append(el('h3', editing ? 'Editar agente' : 'Novo agente'));
    const grid = el('div', undefined, 'ag-form');
    const f = {
      name: Object.assign(el('input'), { required: true, maxLength: 80, value: agent?.name || '' }),
      slug: Object.assign(el('input'), { required: true, maxLength: 40, value: agent?.slug || '', disabled: editing, placeholder: 'resumo-diario' }),
      kind: el('select'),
      owner: Object.assign(el('input'), { maxLength: 80, value: agent?.owner || '', placeholder: 'Quem cuida deste agente' }),
      schedule: Object.assign(el('input'), { type: 'number', min: 1, max: 8760, value: agent?.schedule_hours ?? '', placeholder: 'vazio = sob demanda' }),
      stuck: Object.assign(el('input'), { type: 'number', min: 1, max: 1440, value: agent?.stuck_minutes ?? 30 }),
      description: Object.assign(el('input'), { maxLength: 300, value: agent?.description || '' }),
    };
    Object.entries(KINDS).forEach(([v, l]) => f.kind.append(new Option(l, v)));
    f.kind.value = agent?.kind || 'ai_agent'; f.kind.disabled = Boolean(agent?.system);
    grid.append(field('Nome', f.name), field('Identificador (não muda depois)', f.slug), field('Tipo', f.kind), field('Responsável', f.owner),
      field('Deve rodar a cada (horas)', f.schedule), field('Travado após (minutos sem sinal)', f.stuck), field('Descrição', f.description));
    let enabled;
    if (editing) {
      enabled = Object.assign(el('input'), { type: 'checkbox', checked: agent.enabled });
      const l = el('label', 'Ativo', 'ag-check'); l.prepend(enabled); grid.append(l);
    }
    const save = el('button', editing ? 'Salvar' : 'Criar agente', 'primary'); save.style.marginTop = '14px';
    form.append(grid, save);
    form.onsubmit = e => { e.preventDefault(); guarded(async () => {
      const payload = { name: f.name.value, kind: f.kind.value, owner: f.owner.value, description: f.description.value,
        schedule_hours: f.schedule.value === '' ? null : Number(f.schedule.value), stuck_minutes: Number(f.stuck.value) };
      if (editing) {
        if (agent.system) delete payload.kind;
        payload.enabled = enabled.checked;
        await api('/api/agents?action=update&id=' + agent.id, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('Agente atualizado.', 'success'); await open(agent.id);
      } else {
        const r = await api('/api/agents?action=create', { method: 'POST', body: JSON.stringify({ ...payload, slug: f.slug.value }) });
        secret = { id: r.agent.id, key: r.api_key };
        toast('Agente criado. Copie a chave agora.', 'success'); await open(r.agent.id);
      }
    }); };
    wrap.append(form);
    host.replaceChildren(wrap);
  }

  /* ---------- detalhe ---------- */
  function snippets(agent) {
    const base = location.origin + '/api/agents', key = 'SUA_CHAVE';
    const head = `-H "Authorization: Bearer ${key}" -H "Content-Type: application/json"`;
    return {
      report: `# Uma chamada só, ao final da execução (ideal para Power Automate)\ncurl -X POST "${base}?action=report" ${head} \\\n  -d '{"status":"success","summary":"12 itens processados","duration_ms":8400,\n       "external_id":"2026-12-03-manha","metrics":{"tokens_in":1200,"tokens_out":340,"cost_usd":0.04,"model":"nome-do-modelo"}}'`,
      cycle: `# Execução longa: início, sinais de vida e fim\ncurl -X POST "${base}?action=run-start" ${head} -d '{"trigger":"schedule"}'      # devolve run.id\ncurl -X POST "${base}?action=run-heartbeat" ${head} -d '{"run_id":123,"summary":"50%"}'\ncurl -X POST "${base}?action=run-finish" ${head} -d '{"run_id":123,"status":"failed","error":"timeout na API X"}'`,
      vps: `# Na VPS (qualquer runner, cron ou systemd): o cliente roda a tarefa e reporta sozinho\nexport AGEND_URL="${location.origin}" AGEND_KEY="${key}"\nnode agend-report.js run --trigger schedule --summary "${agent.name}" -- SEU_COMANDO ARGS...\n# Opcional: --metrics-file /tmp/uso.json (a tarefa grava tokens_in, tokens_out, cost_usd, model)`,
      ping: `# Testar a chave\ncurl "${base}?action=ping" -H "Authorization: Bearer ${key}"`,
    };
  }

  function detailView(info) {
    const { agent, health, runs } = info, wrap = el('div');
    const top = el('div', undefined, 'ag-top');
    top.append(btn('← Agentes', () => { selected = null; secret = null; draw(true); }));
    wrap.append(top);

    const head = el('div', undefined, 'panel');
    const row = el('div', undefined, 'ag-top'), left = el('div');
    left.append(el('h2', agent.name), el('p', KINDS[agent.kind] + ' · ' + agent.slug + (agent.owner ? ' · ' + agent.owner : ''), 'ag-muted'));
    row.append(left, badge(STATE, health.state));
    head.append(row);
    if (agent.description) head.append(el('p', agent.description, 'sub'));
    if (health.detail) head.append(el('p', health.detail, health.state === 'saudavel' ? 'sub' : 'notice'));
    const facts = el('p', undefined, 'ag-muted');
    facts.textContent = `Visto por último: ${agent.last_seen_at ? ago(agent.last_seen_at) : 'nunca'} · Intervalo esperado: ${agent.schedule_hours ? agent.schedule_hours + ' h' : 'sob demanda'} · Sucesso: ${health.successRate == null ? '—' : health.successRate + '%'} · Próxima até: ${health.nextExpectedAt ? when(health.nextExpectedAt) : '—'}`;
    head.append(facts);
    const actions = el('div', undefined, 'ag-top'), left2 = el('div', undefined, 'ag-top');
    left2.append(btn('Editar', () => formView(agent)));
    if (agent.slug === 'pesagens-pendentes') left2.append(btn('Abrir console de pesagens', () => App.show('ops')));
    left2.append(btn(agent.has_key ? 'Gerar nova chave' : 'Gerar chave', () => guarded(async () => {
      if (agent.has_key && !confirm('Gerar uma nova chave invalida a atual. Quem usa a chave antiga deixará de conseguir reportar. Continuar?')) return;
      const r = await api('/api/agents?action=rotate-key&id=' + agent.id, { method: 'POST', body: '{}' });
      secret = { id: agent.id, key: r.api_key }; await open(agent.id);
    })));
    actions.append(left2);
    if (!agent.system) actions.append(btn('Excluir', () => guarded(async () => {
      if (!confirm('Excluir "' + agent.name + '" e todo o histórico de execuções? Não dá para desfazer.')) return;
      await api('/api/agents?action=delete&id=' + agent.id, { method: 'DELETE' });
      toast('Agente excluído.', 'success'); selected = null; await draw(true);
    }), 'plain ag-danger'));
    head.append(actions);
    wrap.append(head);

    if (secret && secret.id === agent.id) {
      const p = el('div', undefined, 'panel ag-secret');
      p.append(el('h3', 'Chave de API'), el('p', 'Copie agora: ela não será mostrada de novo. Guarde-a como segredo no Power Automate ou no seu agente.', 'sub'));
      p.append(el('div', secret.key, 'ag-code'), btn('Copiar chave', () => copy(secret.key), 'primary'));
      wrap.append(p);
    }

    const integ = el('div', undefined, 'panel'), d = el('details');
    d.open = !runs.length;
    d.append(el('summary', 'Como reportar execuções'));
    d.append(el('p', agent.has_key ? 'Use a chave deste agente (começa com ' + agent.key_prefix + '…) no lugar de SUA_CHAVE.' : 'Este agente ainda não tem chave: gere uma acima.', 'sub'));
    const sn = snippets(agent);
    [sn.vps, sn.report, sn.cycle, sn.ping].forEach(t => d.append(el('div', t, 'ag-code')));
    d.append(btn('Copiar exemplo de reporte', () => copy(sn.report)));
    integ.append(d); wrap.append(integ);

    const hist = el('div', undefined, 'panel');
    hist.append(el('h3', 'Execuções recentes'));
    if (!runs.length) hist.append(el('p', 'Nenhuma execução reportada ainda.', 'sub'));
    else {
      const t = el('table', undefined, 'table'), hr = el('tr');
      ['#', 'Início', 'Duração', 'Origem', 'Resultado', 'Resumo / erro', 'Uso'].forEach(h => hr.append(el('th', h)));
      t.append(hr);
      for (const r of runs) {
        const tr = el('tr'), res = el('td'), msg = el('td', undefined, 'ag-cell'), m = r.metrics || {};
        res.append(badge(RUN, r.status));
        if (r.summary) msg.append(el('div', r.summary));
        if (r.error) msg.append(el('div', r.error, 'ag-danger'));
        const usage = [m.model, m.tokens_in != null || m.tokens_out != null ? num.format((m.tokens_in || 0) + (m.tokens_out || 0)) + ' tokens' : null, m.cost_usd != null ? usd.format(m.cost_usd) : null, m.items != null ? m.items + ' itens' : null].filter(Boolean).join(' · ');
        tr.append(el('td', r.id), el('td', when(r.started_at)), el('td', dur(r.duration_ms)), el('td', r.trigger), res, msg, el('td', usage || '—', 'ag-cell'));
        t.append(tr);
      }
      const scroll = el('div', undefined, 'table-wrap'); scroll.append(t); hist.append(scroll);
    }
    wrap.append(hist);
    host.replaceChildren(wrap);
  }

  async function open(id) {
    selected = id;
    try { detailView(await api('/api/agents?action=agent&id=' + id)); }
    catch (e) { toast(e.message, 'error'); selected = null; await draw(true); }
  }

  async function draw(reload) {
    if (!host) return;
    if (selected) return open(selected);
    if (reload || !data) {
      try { data = await api('/api/agents?action=overview'); }
      catch (e) { const p = el('div', undefined, 'panel'); p.append(el('h2', 'Não foi possível carregar os agentes'), el('p', e.message, 'notice')); host.replaceChildren(p); data = null; return; }
    }
    host.replaceChildren(overviewView());
  }

  window.Agents = {
    mount(target, user) {
      injectStyle(); host = target; selected = null; secret = null;
      if (!user?.is_admin) { host.replaceChildren(el('p', 'Somente administradores acessam os agentes.', 'notice')); return; }
      draw(true);
    },
  };
})();
