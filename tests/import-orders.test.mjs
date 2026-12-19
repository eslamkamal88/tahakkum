import assert from 'node:assert';
import zlib from 'node:zlib';
import { parseReportFile, parseMoney, parseDate, mapStatus, mergeImportedOrders, SAMPLE_CSV } from '../src/import-orders.js';

// Money/date/status primitives
assert.equal(parseMoney('1,234.50 ر.س'), 1234.5);
assert.equal(parseMoney('٨٥٫٥'), null); // Arabic decimal sep not guessed
assert.equal(parseMoney('85.5'), 85.5);
assert.equal(parseMoney('(20)'), -20);
assert.equal(parseDate('19/12/2026 13:20'), '2026-12-19T10:20:00.000Z'); // Riyadh -> UTC
assert.equal(parseDate('2026-12-19'), '2026-12-19T00:00:00.000Z');
assert.equal(mapStatus('ملغي'), 'cancelled');
assert.equal(mapStatus('Delivered'), 'completed');
assert.equal(mapStatus(''), 'completed');

// Arabic CSV sample
const sample = parseReportFile(Buffer.from(SAMPLE_CSV, 'utf8'), 'orders.csv');
assert.equal(sample.ok, true);
assert.equal(sample.orders.length, 3);
assert.equal(sample.orders[0].platform_order_id, '1001');
assert.equal(sample.orders[0].gross, 85.5);
assert.equal(sample.orders[2].status, 'cancelled');

// English CSV with title rows, quoted cells, footer total, duplicate row
const en = [
    'ToYou Orders Report,,',
    'Order ID,Order Date,Status,Order Total,Net',
    'A1,2026-12-18 10:00,completed,"1,000.00",820',
    'A1,2026-12-18 10:00,completed,"1,000.00",820',
    'A2,18/12/2026,cancelled,50,0',
    'Total,,,1050,820',
].join('\n');
const enParsed = parseReportFile(Buffer.from(en), 'report.csv');
assert.equal(enParsed.ok, true);
assert.equal(enParsed.orders.length, 2, 'duplicate + footer removed');
assert.equal(enParsed.orders[0].gross, 1000);

// Semicolon + no order id -> fingerprint dedup
const noId = 'التاريخ;الحالة;المبلغ\n19/12/2026;مكتمل;60\n19/12/2026;مكتمل;60\n';
const noIdParsed = parseReportFile(Buffer.from(noId, 'utf8'), 'x.csv');
assert.equal(noIdParsed.orders.length, 1);
assert.ok(noIdParsed.orders[0].platform_order_id.startsWith('imp_'));

// HTML ".xls" export
const html = '<table><tr><th>Order ID</th><th>Date</th><th>Total</th></tr>'
    + '<tr><td>H1</td><td>19/12/2026</td><td>75.25</td></tr></table>';
const htmlParsed = parseReportFile(Buffer.from(html), 'orders.xls');
assert.equal(htmlParsed.ok, true);
assert.equal(htmlParsed.orders[0].gross, 75.25);

// Minimal XLSX built in-memory (stored entries, shared strings + inline)
function zipStore(entries) {
    const chunks = [], central = [];
    let offset = 0;
    for (const [name, data] of entries) {
        const nameBuf = Buffer.from(name), body = Buffer.from(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
        local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        chunks.push(local, nameBuf, body);
        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 6);
        cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(body.length, 24);
        cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
        central.push(cen, nameBuf);
        offset += 30 + nameBuf.length + body.length;
    }
    const cenBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cenBuf.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, cenBuf, eocd]);
}
const shared = '<?xml version="1.0"?><sst>'
    + ['Order ID', 'Date', 'Status', 'Total', 'X1', 'completed'].map((s) => `<si><t>${s}</t></si>`).join('') + '</sst>';
const sheet = '<?xml version="1.0"?><worksheet><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2"><v>46000</v></c><c r="C2" t="s"><v>5</v></c><c r="D2"><v>99.5</v></c></row>'
    + '</sheetData></worksheet>';
const xlsx = zipStore([['xl/sharedStrings.xml', shared], ['xl/worksheets/sheet1.xml', sheet]]);
const xParsed = parseReportFile(xlsx, 'orders.xlsx');
assert.equal(xParsed.ok, true, JSON.stringify(xParsed));
assert.equal(xParsed.orders[0].platform_order_id, 'X1');
assert.equal(xParsed.orders[0].gross, 99.5);
assert.ok(xParsed.orders[0].placed_at.startsWith('2025-12')); // excel serial 46000

// Unrecognized file
assert.equal(parseReportFile(Buffer.from('hello,world\n1,2\n'), 'x.csv').ok, false);
assert.equal(parseReportFile(Buffer.from([0xd0, 0xcf, 0, 1]), 'x.xls').reason, 'xls_binary_unsupported');

// Merge with dedup + update + demo removal, fake store
function fakeStore() {
    const data = { orders: [], sync_jobs: [], platform_accounts: [] };
    let n = 0;
    return {
        data,
        find: (c, p) => data[c].filter(p),
        one: (c, p) => data[c].find(p) || null,
        insert: (c, r) => { r.id = 'id' + (++n); data[c].push(r); return r; },
        update: (c, id, patch) => { const r = data[c].find((x) => x.id === id); Object.assign(r, patch); return r; },
        remove: (c, p) => { data[c] = data[c].filter((x) => !p(x)); },
    };
}
const store = fakeStore();
store.insert('orders', { brand_id: 'b1', platform: 'toyou', platform_order_id: 'demo1', status: 'completed', gross: 10, demo: true, placed_at: '2026-12-19T00:00:00Z' });
const first = mergeImportedOrders(store, 'b1', 'toyou', sample.orders);
assert.deepEqual([first.created, first.updated, first.duplicates], [3, 0, 0]);
assert.equal(store.data.orders.filter((o) => o.demo).length, 0, 'demo dropped');
const again = mergeImportedOrders(store, 'b1', 'toyou', sample.orders);
assert.deepEqual([again.created, again.duplicates], [0, 3], 're-upload adds nothing');
const changed = sample.orders.map((o) => o.platform_order_id === '1001' ? { ...o, status: 'cancelled' } : o);
const third = mergeImportedOrders(store, 'b1', 'toyou', changed);
assert.equal(third.updated, 1);
assert.equal(store.data.orders.length, 3);
assert.equal(store.data.platform_accounts[0].import_only, true);
assert.equal(store.data.sync_jobs.filter((j) => j.type === 'file_import').length, 3);

console.log('import-orders tests ok');
