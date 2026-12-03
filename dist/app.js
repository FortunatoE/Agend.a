/* Shell do app: login, navegação, tema, acessos (usuários) e conta. */
const App = (() => {
  const TITLES = { agents: 'Agentes', ops: 'Pesagens pendentes', users: 'Acessos', account: 'Minha conta' };
  let me = null, view = 'agents';

  const $ = s => document.querySelector(s);
  function el(tag, text, cls) {
    const n = document.createElement(tag);
    if (text !== undefined && text !== null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  }
  async function api(url, opts = {}) {
    const r = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Falha na requisição (' + r.status + ').');
    return j;
  }
  let toastTimer;
  function toast(message, kind = 'info') {
    const t = $('#toast');
    clearTimeout(toastTimer);
    t.textContent = message;
    t.className = 'toast show' + (kind === 'error' ? ' error' : '');
    t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    toastTimer = setTimeout(() => t.classList.remove('show'), kind === 'error' ? 8000 : 4500);
  }

  /* tema */
  function setTheme(t) {
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('agenda_theme', t); } catch { /* armazenamento indisponível */ }
  }
  function initTheme() {
    let t = null;
    try { t = localStorage.getItem('agenda_theme'); } catch { /* ignora */ }
    if (!t) t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;
  }

  /* navegação */
  function show(next) {
    view = next;
    document.querySelectorAll('aside nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
    document.querySelectorAll('.view').forEach(s => s.classList.toggle('active', s.id === view));
    $('#heading').textContent = TITLES[view];
    if (view === 'agents') window.Agents?.mount($('#agents'), me);
    if (view === 'ops') window.Ops?.mount($('#ops'), me);
    if (view === 'users') usersPanel();
    if (view === 'account') accountPanel();
  }

  function enter(user) {
    me = user;
    $('#loginScreen').hidden = true;
    $('#app').hidden = false;
    $('#personName').textContent = user.name;
    $('#personRole').textContent = user.is_admin ? 'Administrador' : 'Usuário';
    $('#usersNav').hidden = !user.is_admin;
    show('agents');
  }
  function showLogin() {
    me = null;
    $('#app').hidden = true;
    $('#loginScreen').hidden = false;
    $('#loginUser').focus();
  }

  /* acessos */
  async function usersPanel() {
    const host = $('#users');
    host.replaceChildren();
    if (!me?.is_admin) { host.append(el('p', 'Somente administradores gerenciam acessos.', 'notice')); return; }
    let users;
    try { users = await api('/api/users'); } catch (e) { host.append(el('p', e.message, 'notice')); return; }

    const list = el('div', undefined, 'panel');
    list.append(el('h3', 'Usuários'));
    const wrap = el('div', undefined, 'table-wrap'), t = el('table', undefined, 'table'), hr = el('tr');
    ['Nome', 'Usuário', 'Perfil', 'Situação', ''].forEach(h => hr.append(el('th', h)));
    t.append(hr);
    for (const u of users) {
      const tr = el('tr'), self = u.id === me.id;
      const actions = el('td'), box = el('div', undefined, 'row');
      actions.append(box);
      const patch = async (body, okMsg) => {
        try { await api('/api/users', { method: 'PATCH', body: JSON.stringify({ id: u.id, ...body }) }); toast(okMsg, 'success'); usersPanel(); }
        catch (e) { toast(e.message, 'error'); }
      };
      const mk = (label, fn) => { const b = el('button', label, 'plain'); b.type = 'button'; b.onclick = fn; return b; };
      if (!self) {
        box.append(
          mk(u.is_admin ? 'Tornar usuário' : 'Tornar admin', () => patch({ is_admin: !u.is_admin }, 'Perfil atualizado.')),
          mk(u.active ? 'Desativar' : 'Reativar', () => patch({ active: !u.active }, u.active ? 'Usuário desativado.' : 'Usuário reativado.')),
        );
      }
      box.append(mk('Redefinir senha', () => {
        const pw = prompt('Nova senha temporária para ' + u.username + ' (mínimo 10 caracteres):');
        if (pw) patch({ password: pw }, 'Senha redefinida. O usuário será desconectado.');
      }));
      tr.append(el('td', u.name), el('td', u.username), el('td', u.is_admin ? 'Administrador' : 'Usuário'), el('td', u.active ? 'Ativo' : 'Inativo'), actions);
      t.append(tr);
    }
    wrap.append(t); list.append(wrap);

    const form = el('form', undefined, 'panel');
    form.append(el('h3', 'Novo usuário'), el('p', 'A senha deve ter ao menos 10 caracteres. Peça que o usuário a troque em “Minha conta”.', 'sub'));
    const grid = el('div', undefined, 'grid2');
    const field = (label, type, attrs = {}) => {
      const l = el('label', label), i = el('input'); i.type = type; i.required = true; Object.assign(i, attrs); l.append(i); grid.append(l); return i;
    };
    const name = field('Nome', 'text', { maxLength: 120, autocomplete: 'off' });
    const user = field('Usuário (letras minúsculas, números, . _ -)', 'text', { maxLength: 40, autocomplete: 'off' });
    const pass = field('Senha inicial', 'password', { minLength: 10, autocomplete: 'new-password' });
    const adminLabel = el('label', 'Perfil'), adminSel = el('select');
    [['false', 'Usuário'], ['true', 'Administrador']].forEach(([v, l]) => adminSel.append(new Option(l, v)));
    adminLabel.append(adminSel); grid.append(adminLabel);
    const submit = el('button', 'Criar usuário', 'primary'); submit.style.marginTop = '14px';
    form.append(grid, submit);
    form.onsubmit = async e => {
      e.preventDefault(); submit.disabled = true;
      try {
        await api('/api/users', { method: 'POST', body: JSON.stringify({ name: name.value, username: user.value, password: pass.value, is_admin: adminSel.value === 'true' }) });
        toast('Usuário criado.', 'success'); usersPanel();
      } catch (err) { toast(err.message, 'error'); submit.disabled = false; }
    };
    host.append(list, form);
  }

  /* conta */
  function accountPanel() {
    const host = $('#account');
    const form = el('form', undefined, 'panel');
    form.append(el('h3', 'Trocar senha'), el('p', 'Ao trocar a senha, todas as sessões abertas são encerradas.', 'sub'));
    const grid = el('div', undefined, 'grid2');
    const field = (label, ac) => { const l = el('label', label), i = el('input'); i.type = 'password'; i.required = true; i.autocomplete = ac; l.append(i); grid.append(l); return i; };
    const cur = field('Senha atual', 'current-password'), next = field('Nova senha (mínimo 10 caracteres)', 'new-password');
    next.minLength = 10;
    const submit = el('button', 'Trocar senha', 'primary'); submit.style.marginTop = '14px';
    form.append(grid, submit);
    form.onsubmit = async e => {
      e.preventDefault(); submit.disabled = true;
      try {
        await api('/api/auth', { method: 'POST', body: JSON.stringify({ action: 'change_password', current_password: cur.value, new_password: next.value }) });
        toast('Senha alterada. Entre novamente.', 'success'); showLogin();
      } catch (err) { toast(err.message, 'error'); submit.disabled = false; }
    };
    host.replaceChildren(form);
  }

  async function login(e) {
    e.preventDefault();
    const btn = $('#loginSubmit');
    if (btn.disabled) return;
    btn.disabled = true; btn.textContent = 'Entrando…'; $('#loginError').textContent = '';
    try {
      const r = await api('/api/auth', { method: 'POST', body: JSON.stringify({ action: 'login', username: $('#loginUser').value, password: $('#loginPassword').value }) });
      $('#loginPassword').value = '';
      enter(r.user);
    } catch (err) { $('#loginError').textContent = err.message; }
    btn.disabled = false; btn.textContent = 'Entrar';
  }

  async function start() {
    initTheme();
    document.querySelectorAll('aside nav button').forEach(b => { b.onclick = () => show(b.dataset.view); });
    $('#loginForm').onsubmit = login;
    $('#theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    $('#logout').onclick = async () => {
      try { await api('/api/auth', { method: 'POST', body: JSON.stringify({ action: 'logout' }) }); } catch { /* sessão já encerrada */ }
      showLogin();
    };
    try {
      const r = await api('/api/auth');
      r.user ? enter(r.user) : showLogin();
    } catch { showLogin(); }
  }

  window.toast = toast;
  return { start, el, api, toast, show };
})();
