/** Reading and writing CSV (RFC 4180 style), for collection lists. */

/**
 * Split CSV text into rows of fields. Handles quoted fields ("a, b", doubled "" quotes, line breaks
 * inside quotes) and comma, semicolon or tab delimiters. Each row remembers the line it starts on.
 */
export function splitCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  const src = String(text ?? '').replace(/^﻿/, ''); // a byte order mark (Excel's "CSV UTF-8") is not data
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else { if (ch === '\n') line++; field += ch; }
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      rows.push({ lineNo: rowLine, fields: row });
      row = []; field = ''; line++; rowLine = line;
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push({ lineNo: rowLine, fields: row }); }
  return rows.filter((r) => r.fields.some((f) => f.trim() !== ''));
}

/** Which of comma, semicolon or tab separates the fields, judging by the first non-empty line. */
export function detectDelimiter(text) {
  const header = String(text).split(/\r?\n/).find((l) => l.trim()) ?? '';
  const counts = { '\t': header.split('\t').length, ';': header.split(';').length, ',': header.split(',').length };
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
}

/** One CSV field: quoted when it holds a comma, quote or line break. */
function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV text from a header row and data rows (arrays of values), with CRLF line ends. */
export function toCsv(header, rows) {
  return [header, ...rows].map((row) => row.map(csvField).join(',')).join('\r\n') + '\r\n';
}
