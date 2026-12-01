'use strict';
/* Leitor XLSX em streaming para exportações grandes do SAP (milhares de linhas).
   Lê só a primeira aba, rejeita macros/vínculos externos e fórmulas não são avaliadas. */
const { Readable } = require('stream');
const ExcelJS = require('exceljs');
const yauzl = require('yauzl');

const MAX_FILE = 4000000;      // limite de corpo de uma função Vercel é 4,5 MB
const MAX_UNZIPPED = 120000000;
const MAX_ROWS = 60000;
const MAX_COLS = 120;

function validateZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (err, zip) => {
      if (err) return reject(new Error('Arquivo XLSX inválido.'));
      let entries = 0, total = 0, actual = 0, done = false;
      const fail = () => { if (!done) { done = true; zip.close(); reject(new Error('Arquivo XLSX inválido ou acima dos limites de segurança.')); } };
      zip.on('error', fail);
      zip.on('end', () => { if (!done) { done = true; resolve(); } });
      zip.on('entry', entry => {
        if (++entries > 400 || entry.uncompressedSize > MAX_UNZIPPED || (total += entry.uncompressedSize) > MAX_UNZIPPED
          || entry.generalPurposeBitFlag & 1 || /vbaProject|externalLinks|embeddings/i.test(entry.fileName)) return fail();
        if (entry.fileName.endsWith('/')) return zip.readEntry();
        zip.openReadStream(entry, (e, stream) => {
          if (e) return fail();
          stream.on('data', chunk => { actual += chunk.length; if (actual > MAX_UNZIPPED) { stream.destroy(); fail(); } });
          stream.on('error', fail);
          stream.on('end', () => { if (!done) zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  });
}

function cellValue(v) {
  if (v == null) return '';
  if (v instanceof Date) return v;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v.richText)) return v.richText.map(x => x.text || '').join('');
  if ('result' in v) return cellValue(v.result);
  if (typeof v.text === 'string') return v.text;
  return '';
}

async function readRows(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Arquivo vazio.');
  if (buffer.length > MAX_FILE) throw new Error('Arquivo acima de 4 MB. Filtre a exportação do SAP por período.');
  if (buffer.slice(0, 2).toString('latin1') !== 'PK') throw new Error('O arquivo não é um XLSX (.xlsx).');
  await validateZip(buffer);
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([buffer]), {
    sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'ignore', worksheets: 'emit', entries: 'ignore',
  });
  const rows = [];
  for await (const sheet of reader) {
    for await (const row of sheet) {
      if (row.number > MAX_ROWS) throw new Error('A planilha tem linhas demais (limite ' + MAX_ROWS + ').');
      const out = [];
      row.eachCell({ includeEmpty: false }, (cell, col) => { if (col <= MAX_COLS) out[col - 1] = cellValue(cell.value); });
      rows[row.number - 1] = out;
    }
    break; // somente a primeira aba
  }
  if (!rows.length) throw new Error('A primeira aba da planilha está vazia.');
  return Array.from(rows, r => r || []);
}

module.exports = { readRows, MAX_FILE };
