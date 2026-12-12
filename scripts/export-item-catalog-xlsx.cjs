#!/usr/bin/env node
'use strict';

// Export the full shipped item catalog (with shop-exposure classification) to
// a real .xlsx file, using only Node built-ins (a minimal OOXML + ZIP writer).
//
//   node scripts/export-item-catalog-xlsx.cjs [--out path.xlsx]

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const DATA_FILES = ['front.xml', 'restaurant.xml', 'ingredient.xml', 'recipe.xml', 'perk.xml', 'avatar.xml', 'appointment.xml'];
const attr = (tag, key) => (tag.match(new RegExp('\\b' + key + '="([^"]*)"')) || [])[1];

// ---------------------------------------------------------------------------
// Classification (same rules the client shop uses: ItemChooser.as hides
// `invisible` items unless owned; items without cost AND cash cannot be bought)
// ---------------------------------------------------------------------------

function classify() {
  const items = [];
  for (const file of DATA_FILES) {
    const xml = fs.readFileSync(path.join(__dirname, '..', 'public', 'data', file), 'utf8');
    let group = '';
    for (const m of xml.matchAll(/<group\b[^>]*name="([^"]*)"[^>]*>|<\/group>|<item\b([^>]*)\/?>/g)) {
      if (m[0].startsWith('<group')) { group = m[1]; continue; }
      if (m[0] === '</group>') { group = ''; continue; }
      const t = m[2];
      const id = attr(t, 'id');
      if (!id) continue;
      const costRaw = attr(t, 'cost');
      const cashRaw = attr(t, 'cash');
      const invisible = attr(t, 'invisible') === 'true';
      const exposure = invisible ? 'INVISIBLE - hidden from shop (placeable if owned)' : (costRaw === undefined && cashRaw === undefined) ? 'NO PRICE - not purchasable' : 'SHOP';
      items.push({
        id: Number(id),
        name: attr(t, 'name') || '(unnamed)',
        file,
        group: group || '-',
        exposure,
        cost: costRaw === undefined ? null : Number(costRaw),
        cash: cashRaw === undefined ? null : Number(cashRaw),
        type: attr(t, 'type') || '',
        fanPage: attr(t, 'fanPageFeed') === 'true',
        foodKing: attr(t, 'foodKingFeed') === 'true',
      });
    }
  }
  items.sort((a, b) => a.id - b.id);
  return items;
}

// ---------------------------------------------------------------------------
// Minimal XLSX writer (inline strings, one bold header style)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = -1;
  for (let i = 0; i < buf.length; i += 1) crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function zipEntries(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const compressed = zlib.deflateRawSync(data, { level: 6 }); // ZIP uses raw deflate, not zlib-wrapped
    const crc = crc32(data);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0, 10); // mod time
    header.writeUInt16LE(0, 12); // mod date
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28); // extra length
    local.push(header, name, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0, 8); // flags
    cd.writeUInt16LE(8, 10); // method
    cd.writeUInt16LE(0, 12); // mod time
    cd.writeUInt16LE(0, 14); // mod date
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30); // extra length
    cd.writeUInt16LE(0, 32); // comment length
    cd.writeUInt16LE(0, 34); // disk number start
    cd.writeUInt16LE(0, 36); // internal attributes
    cd.writeUInt32LE(0, 38); // external attributes
    cd.writeUInt32LE(offset, 42); // local header offset
    central.push(cd, name);
    offset += header.length + name.length + compressed.length;
  }
  const centralSize = central.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...local, ...central, eocd]);
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sheetXml(headers, rows) {
  const cell = (value, type) => {
    if (type === 'n' && value !== null && value !== '') {
      return `<c t="n"><v>${value}</v></c>`;
    }
    return `<c t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value ?? '')}</t></is></c>`;
  };
  const rowXml = (values, types, bold) => `<row${bold ? ' r="1"' : ''}>${values.map((v, i) => `<c${bold ? ` s="1"` : ''}${types[i] === 'n' ? ' t="n"' : ' t="inlineStr"'}>${types[i] === 'n' ? `<v>${v}</v>` : `<is><t xml:space="preserve">${xmlEscape(v)}</t></is>`}</c>`).join('')}</row>`;
  const headTypes = headers.map(() => 's');
  const body = rows.map((row) => rowXml(row.values, row.types, false)).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml(headers, headTypes, true)}${body}</sheetData></worksheet>`;
}

function buildWorkbook(sheets) {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`;

  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes) },
    { name: '_rels/.rels', data: Buffer.from(rootRels) },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRels) },
    { name: 'xl/styles.xml', data: Buffer.from(styles) },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: Buffer.from(sheetXml(s.headers, s.rows)) })),
  ];
  return zipEntries(entries);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const outArg = process.argv.indexOf('--out');
  const outPath = outArg !== -1 ? process.argv[outArg + 1] : path.join(__dirname, '..', 'item-shop-exposure.xlsx');

  const items = classify();
  const headers = ['ID', 'Name', 'Data file', 'Group', 'Shop exposure', 'Coin cost', 'PF Cash', 'Type', 'fanPage', 'foodKing'];
  const types = ['n', 's', 's', 's', 's', 'n', 'n', 's', 's', 's'];
  const rowOf = (item) => ({
    values: [item.id, item.name, item.file, item.group, item.exposure, item.cost, item.cash, item.type, item.fanPage ? 'yes' : '', item.foodKing ? 'yes' : ''],
    types,
  });

  const notInShop = items.filter((item) => item.exposure !== 'SHOP');
  const sheets = [
    { name: 'All items', headers, rows: items.map(rowOf) },
    { name: 'Not in shop', headers, rows: notInShop.map(rowOf) },
  ];

  fs.writeFileSync(outPath, buildWorkbook(sheets));
  const exposed = items.filter((item) => item.exposure === 'SHOP').length;
  const invisible = items.filter((item) => item.exposure.startsWith('INVISIBLE')).length;
  const noPrice = items.filter((item) => item.exposure.startsWith('NO PRICE')).length;
  console.log(`Wrote ${outPath}`);
  console.log(`Total items: ${items.length} (shop ${exposed}, invisible ${invisible}, no-price ${noPrice})`);
  console.log(`Sheets: All items (${items.length} rows), Not in shop (${notInShop.length} rows)`);
}

main();
