/* Automações: saúde, execução manual (upload) e destinatários. Somente administradores. */
(() => {
  const STATE = { saudavel: ['Saudável', 'ops-ok'], atrasada: ['Atrasada', 'ops-warn'], falhou: ['Falhou', 'ops-bad'], sem_execucao: ['Sem execução', 'ops-idle'] };
  const EMAIL = { enviado: ['Enviado', 'ops-ok'], aguardando: ['Aguardando envio', 'ops-warn'], falhou: ['Falhou', 'ops-bad'], sem_destinatario: ['Sem destinatário', 'ops-idle'] };
  const dt = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  const dtWall = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' });
  let data = null, latest = null, busy = false;

  const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined && text !== null) n.textContent = text; if (cls) n.className = cls; return n; };
  const badge = (map, key) => { const [label, cls] = map[key] || [key, 'ops-idle']; return el('span', label, 'ops-badge ' + cls); };
  const when = v => (v ? dt.format(new Date(v)) : '—');
  const dur = ms => (ms == null ? '—' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s');

  async function call(url, opts = {}) {
    const r = await fetch(url, opts);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Falha na requisição (' + r.status + ').');
    return j;
  }

  function injectStyle() {
    if (document.getElementById('opsStyle')) return;
    const s = el('style'); s.id = 'opsStyle';
    s.textContent = `.ops-grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
.ops-badge{display:inline-block;white-space:nowrap;padding:2px 10px;border-radius:99px;font-size:12px;font-weight:700}
.ops-ok{background:#dff3e6;color:#1d6b3f}.ops-warn{background:#fdeccd;color:#8a5a0f}.ops-bad{background:#f8dcd9;color:#a23730}.ops-idle{background:var(--soft);color:var(--muted)}
.ops-kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;font-size:13px;margin:10px 0}.ops-kv dt{color:var(--muted)}.ops-kv dd{margin:0}
.ops-table{width:100%;border-collapse:collapse;font-size:13px}.ops-table th{text-align:left;color:var(--muted);font-weight:600;padding:6px 8px;border-bottom:1px solid var(--line)}
.ops-table td button{white-space:nowrap}.ops-table td{padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:middle}.ops-table input{width:100%;min-width:220px}
.ops-num{text-align:right;font-variant-numeric:tabular-nums}.ops-pend{color:var(--red);font-weight:700}
.ops-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.ops-scroll{overflow-x:auto}
.ops-preview{width:100%;height:520px;border:1px solid var(--line);border-radius:8px;background:#fff;margin-top:10px}
.ops-code{background:var(--soft);padding:8px 10px;border-radius:6px;font-family:monospace;font-size:12px;overflow-x:auto;white-space:pre-wrap;word-break:break-all}`;
    document.head.append(s);
  }

  function healthCard(a) {
    const card = el('div', undefined, 'panel');
    const head = el('div', undefined, 'ops-row');
    head.append(el('h3', a.name), badge(STATE, a.health.state));
    card.append(head, el('p', a.description, 'sub'));
    if (a.health.detail) card.append(el('p', a.health.detail, a.health.state === 'falhou' ? 'notice' : 'sub'));
    const kv = el('dl', undefined, 'ops-kv');
    const add = (k, v) => kv.append(el('dt', k), el('dd', v));
    add('Última execução', a.lastRun ? when(a.lastRun.finished_at || a.lastRun.started_at) + ' · ' + (a.lastRun.trigger === 'api' ? 'Power Automate/API' : 'upload manual') : '—');
    add('Duração', a.lastRun ? dur(a.lastRun.duration_ms) : '—');
    add('Taxa de sucesso (10 últimas)', a.health.successRate != null ? a.health.successRate + '%' : '—');
    add('Próxima esperada até', a.nextExpectedAt ? when(new Date(new Date(a.nextExpectedAt).getTime() + 86400000)) : '—');
    if (latest) {
      const sent = latest.centers.filter(c => c.email_status === 'enviado').length;
      add('E-mails da última planilha', sent + ' de ' + latest.centers.length + ' centros');
    }
    card.append(kv);
    return card;
  }

  function uploadPanel() {
    const panel = el('div', undefined, 'panel');
    panel.append(el('h3', 'Executar “Pesagens pendentes”'),
      el('p', 'Envie a exportação de pesagens do SAP (.xlsx). Ticket aberto = sem data de saída e não desativado.', 'sub'));
    const file = el('input'); file.type = 'file'; file.accept = '.xlsx'; file.setAttribute('aria-label', 'Arquivo XLSX do SAP');
    const hours = el('input'); hours.type = 'number'; hours.min = 1; hours.max = 720; hours.value = 24; hours.style.width = '90px'; hours.setAttribute('aria-label', 'Horas para considerar pendente');
    const go = el('button', 'Processar planilha', 'primary'); go.type = 'button';
    const status = el('p', '', 'sub'); status.setAttribute('role', 'status');
    const row = el('div', undefined, 'ops-row');
    const lbl = el('label', 'Pendente após (horas) '); lbl.append(hours);
    row.append(file, lbl, go);
    go.onclick = async () => {
      if (busy) return;
      const f = file.files[0];
      if (!f) { status.textContent = 'Escolha um arquivo .xlsx.'; return; }
      busy = true; go.disabled = true; status.textContent = 'Processando ' + f.name + '…';
      try {
        const res = await call('/api/ops?action=pesagens-upload&pending_after_hours=' + encodeURIComponent(hours.value) + '&filename=' + encodeURIComponent(f.name),
          { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
        toast('Planilha processada: ' + res.totals.open + ' tickets abertos, ' + res.totals.pending + ' pendentes.', 'success');
      } catch (e) { toast(e.message, 'error'); }
      busy = false; go.disabled = false; status.textContent = '';
      await draw(true);
    };
    panel.append(row, status);
    return panel;
  }

  function resultPanel() {
    const panel = el('div', undefined, 'panel');
    panel.append(el('h3', 'Resultado por centro'));
    if (!latest) { panel.append(el('p', 'Nenhuma planilha processada ainda.', 'sub')); return panel; }
    const s = latest.run.summary || {};
    panel.append(el('p', 'Posição do SAP em ' + (s.asOf ? dtWall.format(new Date(s.asOf)) : '—') + ' · pendente = aberto há ' + s.pendingAfterHours + ' h ou mais · ' + (latest.run.source_name || 'sem nome de arquivo'), 'sub'));
    const wrap = el('div', undefined, 'ops-scroll'), t = el('table', undefined, 'ops-table');
    const hr = el('tr'); ['Centro', 'Abertos', 'Pendentes', 'Em andamento', 'E-mail', 'Destinatários', ''].forEach((h, i) => hr.append(el('th', h, i >= 1 && i <= 3 ? 'ops-num' : '')));
    t.append(hr);
    const preview = el('div');
    for (const c of latest.centers) {
      const tr = el('tr');
      tr.append(el('td', c.center + (c.name ? ' · ' + c.name : '')), el('td', c.open_count, 'ops-num'),
        el('td', c.pending_count, 'ops-num' + (c.pending_count ? ' ops-pend' : '')), el('td', c.in_progress_count, 'ops-num'));
      const st = el('td'); st.append(badge(EMAIL, c.emails.length ? c.email_status : 'sem_destinatario')); tr.append(st);
      tr.append(el('td', c.emails.join(', ') || '—'));
      const act = el('td'), b = el('button', 'Ver e-mail', 'plain'); b.type = 'button';
      b.onclick = async () => {
        try {
          const rep = await call('/api/ops?action=report&run=' + latest.run.id);
          const m = rep.centers.find(x => x.center === c.center);
          const f = el('iframe', undefined, 'ops-preview'); f.setAttribute('sandbox', ''); f.title = 'Prévia do e-mail ' + c.center; f.srcdoc = m.html;
          preview.replaceChildren(el('p', 'Assunto: ' + m.subject, 'sub'), f);
        } catch (e) { toast(e.message, 'error'); }
      };
      act.append(b); tr.append(act); t.append(tr);
    }
    wrap.append(t); panel.append(wrap, preview);
    return panel;
  }

  function recipientsPanel() {
    const panel = el('div', undefined, 'panel');
    panel.append(el('h3', 'Destinatários por centro'), el('p', 'Separe vários e-mails por vírgula. Centros sem e-mail não recebem o relatório.', 'sub'));
    const codes = new Set([...data.centers.map(c => c.code), ...(latest ? latest.centers.map(c => c.center) : [])]);
    if (!codes.size) { panel.append(el('p', 'Os centros aparecem aqui depois da primeira planilha processada.', 'sub')); return panel; }
    const byCode = new Map(data.centers.map(c => [c.code, c]));
    const t = el('table', undefined, 'ops-table'), hr = el('tr');
    ['Centro', 'Nome (opcional)', 'E-mails'].forEach(h => hr.append(el('th', h))); t.append(hr);
    const inputs = [];
    for (const code of [...codes].sort()) {
      const cur = byCode.get(code) || { name: '', emails: [] };
      const name = el('input'); name.value = cur.name; name.maxLength = 80; name.setAttribute('aria-label', 'Nome do centro ' + code);
      const mail = el('input'); mail.value = cur.emails.join(', '); mail.placeholder = 'gerente@empresa.com, balanca@empresa.com'; mail.setAttribute('aria-label', 'E-mails do centro ' + code);
      inputs.push({ code, name, mail });
      const tr = el('tr'); [el('td', code), (() => { const d = el('td'); d.append(name); return d; })(), (() => { const d = el('td'); d.append(mail); return d; })()].forEach(x => tr.append(x)); t.append(tr);
    }
    const save = el('button', 'Salvar destinatários', 'primary'); save.type = 'button';
    save.onclick = async () => {
      try {
        await call('/api/ops?action=centers', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ centers: inputs.map(i => ({ code: i.code, name: i.name.value, emails: i.mail.value })) }) });
        toast('Destinatários salvos.', 'success'); await draw(true);
      } catch (e) { toast(e.message, 'error'); }
    };
    const wrap = el('div', undefined, 'ops-scroll'); wrap.append(t);
    panel.append(wrap, save);
    return panel;
  }

  function historyPanel() {
    const panel = el('div', undefined, 'panel');
    panel.append(el('h3', 'Histórico de execuções'));
    const runs = data.automations.flatMap(a => a.recentRuns);
    if (!runs.length) { panel.append(el('p', 'Sem execuções.', 'sub')); return panel; }
    const t = el('table', undefined, 'ops-table'), hr = el('tr');
    ['#', 'Quando', 'Origem', 'Arquivo', 'Resultado', 'Duração'].forEach(h => hr.append(el('th', h))); t.append(hr);
    for (const r of runs) {
      const tr = el('tr'), res = el('td');
      res.append(badge({ success: ['Sucesso', 'ops-ok'], failed: ['Falhou', 'ops-bad'] }, r.status));
      if (r.status === 'failed') res.append(el('div', r.error, 'sub'));
      else if (r.summary?.totals) res.append(el('div', r.summary.totals.open + ' abertos · ' + r.summary.totals.pending + ' pendentes', 'sub'));
      tr.append(el('td', r.id), el('td', when(r.finished_at || r.started_at)), el('td', r.trigger === 'api' ? 'Power Automate/API' : 'Upload'), el('td', r.source_name || '—'), res, el('td', dur(r.duration_ms)));
      t.append(tr);
    }
    const wrap = el('div', undefined, 'ops-scroll'); wrap.append(t); panel.append(wrap);
    return panel;
  }

  function integrationPanel() {
    const panel = el('div', undefined, 'panel'), d = el('details');
    d.append(el('summary', 'Integração com Power Automate'));
    const base = location.origin + '/api/ops';
    d.append(el('p', 'Defina a variável OPS_API_TOKEN (32+ caracteres) na Vercel e envie-a no cabeçalho Authorization: Bearer <token>. Fluxo sugerido:', 'sub'));
    d.append(el('div', '1) POST ' + base + '?action=pesagens-upload&filename=pesagens.xlsx\n   Corpo: o XLSX (Content-Type: application/octet-stream) ou JSON {"content_base64": "..."}\n\n2) GET ' + base + '?action=report&run=latest\n   Para cada item de "centers" com send=true: enviar e-mail com "to" (separado por ;), "subject" e "html".\n\n3) POST ' + base + '?action=email-status\n   Corpo JSON: {"run_id": 12, "center": "FBE1", "status": "enviado"}  (ou "falhou", com "detail")', 'ops-code'));
    panel.append(d);
    return panel;
  }

  async function draw(reload) {
    const host = document.getElementById('ops');
    if (!host) return;
    if (reload || !data) {
      try {
        data = await call('/api/ops?action=overview');
        const has = data.automations.some(a => a.lastRun && a.lastRun.status === 'success');
        latest = has ? await call('/api/ops?action=run&id=latest') : null;
      } catch (e) {
        const p = el('div', undefined, 'panel'); p.append(el('h2', 'Não foi possível carregar as automações'), el('p', e.message, 'notice'));
        host.replaceChildren(p); data = null; return;
      }
    }
    const grid = el('div', undefined, 'ops-grid');
    data.automations.forEach(a => grid.append(healthCard(a)));
    host.replaceChildren(grid, uploadPanel(), resultPanel(), recipientsPanel(), historyPanel(), integrationPanel());
  }

  function visibility() {
    const b = document.querySelector('.nav [data-view="ops"]');
    if (b) b.hidden = !(typeof current !== 'undefined' && current?.is_admin);
  }
  window.opsRender = () => { injectStyle(); visibility(); if (typeof current !== 'undefined' && current?.is_admin) draw(true); };
  const original = window.render;
  if (typeof original === 'function') window.render = function () { visibility(); return original.apply(this, arguments); };
})();
