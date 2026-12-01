'use strict';
/* Monta o e-mail semanal de pesagens pendentes de um centro. HTML com estilos inline
   (compatível com Outlook / Power Automate). Todo texto vindo do SAP é escapado. */

const MAX_ROWS = 200;
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const p2 = n => String(n).padStart(2, '0');

function fmtStamp(ms) {
  const d = new Date(ms); // relógio de parede do SAP, guardado como UTC neutro
  return `${p2(d.getUTCDate())}/${p2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}
function fmtDay(ms) { return fmtStamp(ms).slice(0, 10); }
function fmtAge(hours) {
  if (hours < 1) return 'menos de 1 h';
  if (hours < 24) return Math.floor(hours) + ' h';
  const d = Math.floor(hours / 24), h = Math.floor(hours % 24);
  return d + ' d' + (h ? ' ' + h + ' h' : '');
}
const typeLabel = t => (t === 'E' ? 'Entrada' : t === 'S' ? 'Saída' : t || '—');
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

const TH = 'style="text-align:left;padding:6px 10px;background:#123d2c;color:#fff;font-size:12px;white-space:nowrap"';
const TD = 'style="padding:6px 10px;border-bottom:1px solid #d9e5dc;font-size:13px;vertical-align:top"';

function table(rows) {
  const shown = rows.slice(0, MAX_ROWS);
  const head = ['Ticket', 'Tipo', 'Entrada', 'Tempo aberto', 'Falta pesar', 'Material', 'Placa', 'Motorista / Transportadora', 'Usuário'];
  const body = shown.map(t => '<tr>' + [
    '<b>' + esc(t.ticket) + '</b>', typeLabel(t.type), fmtStamp(t.entryAt), fmtAge(t.ageHours), esc(t.missing),
    esc(t.material), esc(t.plate), esc(t.driver), esc(t.user),
  ].map(c => `<td ${TD}>${c}</td>`).join('') + '</tr>').join('');
  const more = rows.length > shown.length ? `<p style="font-size:12px;color:#64776d">… e mais ${rows.length - shown.length} tickets não listados.</p>` : '';
  return `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%"><tr>${head.map(h => `<th ${TH}>${h}</th>`).join('')}</tr>${body}</table>${more}`;
}

function buildEmail(center, analysis, { reportDate = null, appUrl = '' } = {}) {
  const pending = center.tickets.filter(t => t.status === 'pendente');
  const inProgress = center.tickets.filter(t => t.status === 'em_andamento');
  const hours = analysis.pendingAfterHours;
  const day = fmtDay(reportDate ?? analysis.asOf);
  const subject = `[Agend.a] Pesagens pendentes · ${center.code} · ` + (pending.length
    ? plural(pending.length, 'ticket pendente', 'tickets pendentes') : 'nenhum ticket pendente') + ` · ${day}`;

  const sections = [];
  if (pending.length) {
    sections.push(`<h3 style="color:#c64a43;margin:18px 0 6px">Pendentes há mais de ${hours} h (${pending.length})</h3>
<p style="margin:0 0 8px;font-size:13px">Pesagens iniciadas e não finalizadas. Finalize no SAP ou, se o ticket foi aberto por engano, desative-o informando o motivo.</p>${table(pending)}`);
  } else {
    sections.push(`<p style="margin:16px 0;padding:12px;background:#eaf0ea;border-radius:8px">✓ Nenhum ticket pendente há mais de ${hours} h neste centro.</p>`);
  }
  if (inProgress.length) {
    sections.push(`<h3 style="color:#c98226;margin:22px 0 6px">Em andamento (${inProgress.length})</h3>
<p style="margin:0 0 8px;font-size:13px">Abertos há menos de ${hours} h, normalmente caminhões ainda em operação. Apenas para acompanhamento.</p>${table(inProgress)}`);
  }
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;color:#16352a;max-width:960px">
<h2 style="margin:0 0 4px">Pesagens pendentes · ${esc(center.code)}</h2>
<p style="margin:0;color:#64776d;font-size:13px">Posição do SAP em ${fmtStamp(analysis.asOf)} · ${plural(center.open, 'ticket aberto', 'tickets abertos')} no centro</p>
${sections.join('\n')}
<p style="margin-top:24px;font-size:12px;color:#64776d">Ticket aberto = sem data de saída e não desativado. Relatório gerado automaticamente pela Agend.a${appUrl ? ' · <a href="' + esc(appUrl) + '">abrir plataforma</a>' : ''}.</p>
</div>`;

  const lines = [`Pesagens pendentes · ${center.code} · posição ${fmtStamp(analysis.asOf)}`, ''];
  const textRows = (title, rows) => {
    if (!rows.length) return;
    lines.push(title);
    rows.slice(0, MAX_ROWS).forEach(t => lines.push(`  ${t.ticket} · ${typeLabel(t.type)} · ${fmtStamp(t.entryAt)} · ${fmtAge(t.ageHours)} · falta ${t.missing} · ${t.material} · ${t.plate} · ${t.driver}`));
    lines.push('');
  };
  textRows(`PENDENTES há mais de ${hours} h (${pending.length})`, pending);
  if (!pending.length) lines.push(`Nenhum ticket pendente há mais de ${hours} h.`, '');
  textRows(`EM ANDAMENTO (${inProgress.length})`, inProgress);
  return { subject, html, text: lines.join('\n') };
}

module.exports = { buildEmail, fmtStamp, fmtAge };
