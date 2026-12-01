const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { readRows } = require('../lib/ops-xlsx');
const { parseTickets, analyze } = require('../lib/ops-pesagens');

async function workbook(rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  rows.forEach(r => ws.addRow(r));
  wb.addWorksheet('Outra').addRow(['ignorada']);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('lê a primeira aba em streaming e alimenta o parser', async () => {
  const header = ['Cen.', 'Ticket', 'Tipo de Ticket', 'Peso Bruto', 'Peso Tara', 'Data Entrada', 'Hora Entrada', 'Data Saída', 'Desativado?'];
  const buffer = await workbook([
    [], header,
    ['FBE1', '1', 'E', '74.030,000', '0,000', '23.11.2026', '07:00:00', '', ''],
    ['FBE1', '2', 'S', '10,000', '5,000', '01.12.2026', '07:00:00', '01.12.2026', ''],
  ]);
  const rows = await readRows(buffer);
  const a = analyze(parseTickets(rows).tickets);
  assert.equal(a.totals.open, 1);
  assert.equal(a.totals.pending, 1);
});

test('rejeita arquivos que não são XLSX', async () => {
  await assert.rejects(readRows(Buffer.from('Cen.;Ticket\nFBE1;1')), /não é um XLSX/);
  await assert.rejects(readRows(Buffer.alloc(0)), /vazio/);
  await assert.rejects(readRows(Buffer.concat([Buffer.from('PK'), Buffer.alloc(100)])), /inválido/);
});
