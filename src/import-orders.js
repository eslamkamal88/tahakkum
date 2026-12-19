// Smart report-file import: the fallback that works for EVERY delivery app
// even when its API/portal pull is blocked (ToYou 403, Cloudflare, no
// connector yet). The merchant downloads the orders/sales report from the
// app's own merchant portal (CSV or Excel) and uploads it here; rows are
// parsed, normalized into the same order shape the connectors produce, and
// merged with dedup so re-uploading an overlapping report never doubles
// sales. Dashboard, analytics and invoices read the same orders collection,
// so imported data flows into sales/invoices/net automatically.
//
// No new dependencies: CSV/TSV parsing is hand-rolled, and .xlsx is read by
// unzipping (node:zlib) + minimal XML extraction. Legacy binary .xls is not
// parsed; portals that export ".xls" usually emit HTML/CSV text, which we
// detect and parse as text.
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const norm = (s) => String(s ?? '')
    .replace(/^\uFEFF/, '')
    .trim().toLowerCase()
    .replace(/[ً-ٰٟ]/g, '')          // Arabic diacritics
    .replace(/[إأآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
    .replace(/[^a-z0-9؀-ۿ]+/g, ' ')
    .trim();

// Header aliases per field, Arabic + English, as portals actually label them.
const ALIASES = {
    id: ['order id', 'order number', 'order no', 'order', 'id', 'رقم الطلب', 'رقم طلب', 'كود الطلب', 'معرف الطلب', 'الطلب'],
    date: ['date', 'order date', 'created at', 'created', 'placed at', 'time', 'datetime', 'delivery date', 'تاريخ الطلب', 'التاريخ', 'تاريخ', 'وقت الطلب', 'الوقت', 'يوم'],
    status: ['status', 'state', 'order status', 'الحاله', 'حاله الطلب', 'الحالة', 'حالة الطلب'],
    gross: ['total', 'order total', 'gross', 'amount', 'order amount', 'subtotal', 'sales', 'revenue', 'cost', 'price', 'الاجمالي', 'اجمالي الطلب', 'قيمه الطلب', 'المبلغ', 'المبيعات', 'السعر', 'الاجمالى', 'قيمة الطلب'],
    net: ['net', 'net amount', 'payout', 'merchant amount', 'الصافي', 'صافي', 'المستحق', 'صافي المبلغ'],
    commission: ['commission', 'commission amount', 'fee', 'العموله', 'العمولة', 'قيمه العموله'],
    customer: ['customer', 'customer name', 'customer id', 'العميل', 'اسم العميل'],
};
const ALIAS_INDEX = new Map();
for (const [field, names] of Object.entries(ALIASES)) for (const n of names) ALIAS_INDEX.set(norm(n), field);

const CANCEL_WORDS = ['cancel', 'ملغي', 'ملغى', 'الغاء', 'إلغاء', 'مرفوض', 'rejected', 'refunded', 'مسترجع'];
const DONE_WORDS = ['delivered', 'completed', 'complete', 'done', 'success', 'مكتمل', 'تم التوصيل', 'مسلم', 'ناجح', 'منفذ'];

export function mapStatus(raw) {
    const s = norm(raw);
    if (!s) return 'completed';
    if (CANCEL_WORDS.some((w) => s.includes(norm(w)))) return 'cancelled';
    if (DONE_WORDS.some((w) => s.includes(norm(w)))) return 'completed';
    return s.replace(/\s+/g, '_').slice(0, 40) || 'completed';
}

export function parseMoney(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    // Arabic-Indic digits, thousands separators, currency words, (123) negatives.
    let s = String(raw).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
        .replace(/ر\.?س|SAR|SR|ريال/gi, '').trim();
    const neg = /^\(.*\)$/.test(s);
    s = s.replace(/[(),\s]/g, '');
    if (!/^-?\d*\.?\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? (neg ? -n : n) : null;
}

export function parseDate(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    if (typeof raw === 'number' && raw > 20000 && raw < 80000) {
        // Excel serial date (days since 1899-12-30), treated as Riyadh local.
        const ms = (raw - 25569) * 86400000 - 3 * 3600000;
        return new Date(ms).toISOString();
    }
    let s = String(raw).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).trim();
    // dd/mm/yyyy or dd-mm-yyyy (portal default in SA), optional time.
    const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?/i);
    if (m) {
        let [, d, mo, y, hh = '12', mm = '0', ss = '0', ap] = m;
        y = Number(y); if (y < 100) y += 2000;
        hh = Number(hh);
        if (ap && /pm/i.test(ap) && hh < 12) hh += 12;
        if (ap && /am/i.test(ap) && hh === 12) hh = 0;
        // If first part > 12 it must be the day; if second > 12 swap (mm/dd).
        if (Number(d) <= 12 && Number(mo) > 12) [d, mo] = [mo, d];
        const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+03:00`;
        const t = Date.parse(iso);
        return Number.isNaN(t) ? null : new Date(t).toISOString();
    }
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
}

// --- CSV/TSV ---------------------------------------------------------------
export function parseDelimited(text) {
    const clean = String(text).replace(/^\uFEFF/, '');
    const firstLine = clean.split(/\r?\n/, 1)[0] || '';
    const counts = [',', ';', '\t', '|'].map((d) => [d, firstLine.split(d).length - 1]);
    counts.sort((a, b) => b[1] - a[1]);
    const delim = counts[0][1] > 0 ? counts[0][0] : ',';
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < clean.length; i++) {
        const c = clean[i];
        if (quoted) {
            if (c === '"') {
                if (clean[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
            } else cell += c;
        } else if (c === '"') quoted = true;
        else if (c === delim) { row.push(cell); cell = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && clean[i + 1] === '\n') i++;
            row.push(cell); cell = '';
            if (row.some((x) => String(x).trim() !== '')) rows.push(row);
            row = [];
        } else cell += c;
    }
    row.push(cell);
    if (row.some((x) => String(x).trim() !== '')) rows.push(row);
    return rows;
}

// --- XLSX (zip + XML, no deps) ----------------------------------------------
function unzipEntries(buf) {
    // Find End Of Central Directory, then walk local headers via central dir.
    let eocd = -1;
    for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65536; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('bad_xlsx');
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    const out = new Map();
    for (let n = 0; n < count; n++) {
        if (buf.readUInt32LE(off) !== 0x02014b50) break;
        const method = buf.readUInt16LE(off + 10);
        const compSize = buf.readUInt32LE(off + 20);
        const nameLen = buf.readUInt16LE(off + 28);
        const extraLen = buf.readUInt16LE(off + 30);
        const commentLen = buf.readUInt16LE(off + 32);
        const localOff = buf.readUInt32LE(off + 42);
        const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
        const lNameLen = buf.readUInt16LE(localOff + 26);
        const lExtraLen = buf.readUInt16LE(localOff + 28);
        const dataStart = localOff + 30 + lNameLen + lExtraLen;
        const comp = buf.subarray(dataStart, dataStart + compSize);
        try {
            out.set(name, method === 0 ? Buffer.from(comp) : zlib.inflateRawSync(comp));
        } catch { /* skip unreadable entry */ }
        off += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}

const xmlText = (s) => String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

export function parseXlsx(buf) {
    const entries = unzipEntries(buf);
    const shared = [];
    const ss = entries.get('xl/sharedStrings.xml');
    if (ss) {
        for (const si of ss.toString('utf8').match(/<si>[\s\S]*?<\/si>/g) || []) {
            shared.push([...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => xmlText(m[1])).join(''));
        }
    }
    const sheetName = [...entries.keys()].find((k) => /^xl\/worksheets\/sheet1\.xml$/.test(k))
        || [...entries.keys()].find((k) => /^xl\/worksheets\/.+\.xml$/.test(k));
    if (!sheetName) throw new Error('bad_xlsx');
    const xml = entries.get(sheetName).toString('utf8');
    const colIdx = (ref) => {
        let n = 0;
        for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
        return n - 1;
    };
    const rows = [];
    for (const rowXml of xml.match(/<row[^>]*>[\s\S]*?<\/row>/g) || []) {
        const cells = [];
        for (const m of rowXml.matchAll(/<c\s+([^>]*)>([\s\S]*?)<\/c>|<c\s+([^>]*)\/>/g)) {
            const attrs = m[1] || m[3] || '';
            const inner = m[2] || '';
            const ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1];
            const type = (attrs.match(/t="(\w+)"/) || [])[1];
            let value = '';
            const v = inner.match(/<v>([\s\S]*?)<\/v>/);
            const is = inner.match(/<is>[\s\S]*?<\/is>/);
            if (type === 's' && v) value = shared[Number(v[1])] ?? '';
            else if (is) value = [...is[0].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlText(x[1])).join('');
            else if (v) value = xmlText(v[1]);
            const idx = ref ? colIdx(ref) : cells.length;
            cells[idx] = /^-?\d+\.?\d*$/.test(value) && type !== 's' && type !== 'str' ? Number(value) : value;
        }
        if (cells.some((x) => x !== undefined && String(x).trim() !== '')) {
            rows.push(Array.from({ length: cells.length }, (_, i) => cells[i] ?? ''));
        }
    }
    return rows;
}

// --- Rows -> orders ----------------------------------------------------------
// Finds the header row (portals often prepend title/blank rows), maps columns
// by alias, and normalizes each data row. Rows without a usable amount or
// date are skipped and counted, never guessed.
export function rowsToOrders(rows) {
    let headerIdx = -1, colMap = null;
    for (let i = 0; i < Math.min(rows.length, 15); i++) {
        const map = {};
        rows[i].forEach((cell, idx) => {
            const field = ALIAS_INDEX.get(norm(cell));
            if (field && map[field] === undefined) map[field] = idx;
        });
        if (map.gross !== undefined && (map.id !== undefined || map.date !== undefined)) {
            headerIdx = i; colMap = map; break;
        }
    }
    if (headerIdx < 0) return { ok: false, reason: 'headers_not_recognized', orders: [], skipped: 0 };
    const orders = [];
    let skipped = 0;
    const seen = new Set();
    for (let i = headerIdx + 1; i < rows.length; i++) {
        const r = rows[i];
        const get = (f) => (colMap[f] !== undefined ? r[colMap[f]] : undefined);
        const gross = parseMoney(get('gross'));
        const placed = parseDate(get('date'));
        const rawId = get('id') !== undefined ? String(get('id')).trim() : '';
        // Summary/total footer rows: no id and no date, or labelled total.
        if (gross === null || gross < 0 || (!rawId && !placed) || /total|اجمالي|المجموع/i.test(rawId)) { skipped++; continue; }
        const status = mapStatus(get('status'));
        const net = parseMoney(get('net'));
        const commission = parseMoney(get('commission'));
        // Dedup key: the portal order id when present; otherwise a stable
        // fingerprint so re-uploading the same report adds nothing.
        const platform_order_id = rawId || 'imp_' + crypto.createHash('sha1')
            .update(`${placed || ''}|${gross}|${status}|${get('customer') || ''}`).digest('hex').slice(0, 16);
        if (seen.has(platform_order_id)) { skipped++; continue; }
        seen.add(platform_order_id);
        orders.push({
            platform_order_id,
            status,
            gross: Math.round(gross * 100) / 100,
            net: net !== null ? Math.round(net * 100) / 100
                : commission !== null ? Math.round((gross - commission) * 100) / 100 : null,
            commission_amount: commission,
            placed_at: placed || new Date().toISOString(),
            customer_hash: get('customer')
                ? crypto.createHash('sha256').update(String(get('customer')).trim().toLowerCase()).digest('hex').slice(0, 24)
                : null,
        });
    }
    return { ok: orders.length > 0, reason: orders.length ? null : 'no_order_rows', orders, skipped, columns: Object.keys(colMap) };
}

export function parseReportFile(buf, filename = '') {
    const name = String(filename).toLowerCase();
    const isZip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b;
    if (isZip || name.endsWith('.xlsx')) return rowsToOrders(parseXlsx(buf));
    const text = buf.toString('utf8');
    if (/<table[\s>]/i.test(text)) {
        // Portals often export ".xls" as an HTML table.
        const rows = [...text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((tr) =>
            [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
                .map((c) => xmlText(c[1].replace(/<[^>]+>/g, ' ')).trim()));
        return rowsToOrders(rows);
    }
    if (buf.includes(0)) return { ok: false, reason: 'xls_binary_unsupported', orders: [], skipped: 0 };
    return rowsToOrders(parseDelimited(text));
}

// Merge imported orders into the store with dedup against everything already
// held for this brand+platform (API-pulled or previously imported). Existing
// orders are updated only when the file carries newer truth (status/amount);
// demo rows for the platform are dropped once real data lands.
export function mergeImportedOrders(store, brandId, platform, orders, actor = 'import') {
    let created = 0, updated = 0, duplicates = 0;
    store.remove('orders', (o) => o.brand_id === brandId && o.platform === platform && o.demo);
    for (const o of orders) {
        const existing = store.one('orders', (x) => x.brand_id === brandId && x.platform === platform
            && String(x.platform_order_id) === String(o.platform_order_id) && !x.demo);
        if (existing) {
            if (existing.status !== o.status || existing.gross !== o.gross) {
                store.update('orders', existing.id, {
                    status: o.status, gross: o.gross,
                    ...(o.net !== null && o.net !== undefined ? { net: o.net } : {}),
                    source: existing.source || 'file_import',
                });
                updated++;
            } else duplicates++;
            continue;
        }
        store.insert('orders', {
            brand_id: brandId, platform,
            platform_order_id: o.platform_order_id,
            status: o.status, gross: o.gross,
            commission_rate: 0,
            net: o.net ?? o.gross,
            customer_hash: o.customer_hash || null,
            placed_at: o.placed_at, demo: false, source: 'file_import',
        });
        created++;
    }
    const at = new Date().toISOString();
    store.insert('sync_jobs', { brand_id: brandId, platform, type: 'file_import', orders: created + updated, at, actor });
    // Reflect the import on the app card even if credentials were never
    // linked: a placeholder account (no credentials) carrying import state.
    let acc = store.one('platform_accounts', (a) => a.brand_id === brandId && a.platform === platform);
    if (!acc) {
        acc = store.insert('platform_accounts', {
            brand_id: brandId, platform, username: 'استيراد ملف', vault_ref: null,
            status: 'active', consecutive_failures: 0, import_only: true,
        });
    }
    store.update('platform_accounts', acc.id, {
        last_import_at: at, last_rows: created + updated,
        ...(acc.import_only ? { status: 'active', last_error: null, last_sync_at: at, last_success_at: at } : {}),
    });
    return { created, updated, duplicates, total: orders.length };
}

export const SAMPLE_CSV = [
    'رقم الطلب,تاريخ الطلب,الحالة,إجمالي الطلب,الصافي',
    '1001,19/12/2026 13:20,مكتمل,85.50,70.11',
    '1002,19/12/2026 14:05,مكتمل,120.00,98.40',
    '1003,19/12/2026 15:40,ملغي,45.00,0',
].join('\n') + '\n';
