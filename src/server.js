// Tahakkum API + static host. Node stdlib only (no npm install needed for the skeleton).
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.js';
import { encryptSecret, decryptSecret, hashPassword, verifyPassword, randomToken } from './vault.js';
import { seed, seedCatalog } from './seed.js';
import { startScheduler } from './scheduler.js';
import { PLATFORMS, getConnector } from './connectors/index.js';
import { mapApiOrder } from './connectors/jahez-api.js';
import { mapOrder as mapJahezPortalOrder } from './connectors/jahez-portal.js';
import { generateWeeklyReport, previousWeekRange } from './report.js';
import { parseReportFile, mergeImportedOrders, SAMPLE_CSV } from './import-orders.js';

const DATA_DIR = process.env.DATA_DIR || new URL('../data', import.meta.url).pathname;
const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = new URL('../public', import.meta.url).pathname;

console.log('[tahakkum] booting');
const store = new Store(DATA_DIR);
await store.init();
console.log('[tahakkum] store loaded');
await seed(store, { quiet: true });
// One-time rename requested by the owner (2026-12-14): the Toyou test brand
// is the Italian Oven restaurant. Exact-name match only; no orders, rates or
// accounts are touched, and it is a no-op once renamed.
for (const b of store.find('brands', (x) => x.name_ar === 'اختبار تويو الجديد')) {
    store.update('brands', b.id, { name_ar: 'مطعم الفرن الإيطالي', name_en: 'Italian Oven Restaurant' });
    store.insert('audit_log', { actor: 'system', action: 'brand_renamed', brand_id: b.id, to: 'مطعم الفرن الإيطالي' });
}
// Clients & licensing migration (2026-12-14): every merchant login is a
// tenant with one license. Existing merchants are grandfathered as active
// with no expiry so nobody loses access.
// Owner-admin-only migration (2026-12-14, owner's explicit request): the
// owner page is client/license administration only and shows no brands.
// Legacy brands that belonged to the owner (or had no tenant) are preserved
// exactly as-is — orders, platform links and commission rates untouched —
// under an internal archive client. The owner reaches that data later from
// Clients & licenses by resetting the archive client's password and signing
// in with it; the archive cannot be suspended, expired or deleted.
{
    const owner = store.one('users', (u) => u.role === 'owner');
    const legacyBrands = owner
        ? store.find('brands', (b) => !b.tenant_id || b.tenant_id === owner.id)
        : [];
    let archive = store.one('users', (u) => u.internal_archive === true);
    if (!archive && legacyBrands.length) {
        const email = store.one('users', (u) => u.email === 'archive@tahakkum.internal')
            ? `archive-${randomToken().slice(0, 8).toLowerCase()}@tahakkum.internal`
            : 'archive@tahakkum.internal';
        archive = store.insert('users', {
            email, password_hash: hashPassword(randomToken() + randomToken()),
            role: 'merchant', name: 'بيانات محفوظة', internal_archive: true,
        });
    }
    if (archive) {
        const moved = [];
        for (const b of legacyBrands) {
            store.update('brands', b.id, { tenant_id: archive.id });
            moved.push(b.id);
        }
        const archiveBrandCount = store.find('brands', (b) => b.tenant_id === archive.id).length;
        const lic = store.one('licenses', (l) => l.tenant_id === archive.id);
        if (!lic) {
            store.insert('licenses', {
                tenant_id: archive.id, restaurant_name: 'بيانات محفوظة', contact_name: 'بيانات محفوظة',
                status: 'active', starts_at: new Date().toISOString(), expires_at: null,
                max_brands: Math.max(1, archiveBrandCount),
                notes: 'حساب داخلي لحفظ براندات المالك السابقة وبياناتها',
                terms_accepted_at: new Date().toISOString(),
            });
        } else {
            store.update('licenses', lic.id, {
                status: 'active', expires_at: null,
                max_brands: Math.max(lic.max_brands || 1, archiveBrandCount, 1),
            });
        }
        if (moved.length) {
            store.insert('audit_log', { actor: 'system', action: 'owner_brands_archived', brand_ids: moved, archive_tenant_id: archive.id });
        }
    }
    for (const m of store.find('users', (u) => u.role === 'merchant')) {
        if (!store.one('licenses', (l) => l.tenant_id === m.id)) {
            store.insert('licenses', {
                tenant_id: m.id, restaurant_name: m.name || '', contact_name: m.name || '',
                status: 'active', starts_at: new Date().toISOString(), expires_at: null,
                max_brands: Math.max(1, store.find('brands', (b) => b.tenant_id === m.id).length),
                notes: 'grandfathered existing client', terms_accepted_at: null,
            });
        }
    }
}
await store.flush();
const scheduler = startScheduler(store);
const passwordChanges = new Set();

function sameOrigin(req) {
    try {
        const proto = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
        return req.headers.origin === new URL(`${proto}://${req.headers.host}`).origin;
    } catch { return false; }
}

function parseCookies(req) {
    return Object.fromEntries((req.headers.cookie || '').split(';').filter(Boolean).map((c) => {
        const i = c.indexOf('=');
        return [c.slice(0, i).trim(), decodeURIComponent(c.slice(i + 1).trim())];
    }));
}

function currentUser(req) {
    const token = parseCookies(req).th_session;
    if (!token) return null;
    const session = store.one('sessions', (s) => s.token === token && new Date(s.expires_at) > new Date());
    if (!session) return null;
    return store.one('users', (u) => u.id === session.user_id);
}

function licenseFor(user) {
    if (!user || user.role !== 'merchant') return null;
    return store.one('licenses', (l) => l.tenant_id === user.id);
}
function licenseBlock(user) {
    const lic = licenseFor(user);
    if (!lic) return null;
    if (lic.status === 'suspended') return 'license_suspended';
    if (lic.expires_at && new Date(lic.expires_at) <= new Date()) return 'license_expired';
    return null;
}
function licenseBlockedBody(code, lic) {
    return {
        error: code,
        message_ar: code === 'license_expired'
            ? 'انتهى ترخيص حسابك في تحكم. تواصل معنا لتجديد الاشتراك واستعادة الدخول.'
            : 'تم إيقاف ترخيص حسابك في تحكم مؤقتًا. تواصل معنا لمعرفة السبب وإعادة التفعيل.',
        message_en: code === 'license_expired'
            ? 'Your Tahakkum license has expired. Contact us to renew and restore access.'
            : 'Your Tahakkum license is currently suspended. Contact us to reactivate it.',
        expires_at: lic ? lic.expires_at : null,
    };
}
function publicLicense(lic) {
    if (!lic) return null;
    const { id, tenant_id, ...rest } = lic;
    return { ...rest, state: lic.status === 'suspended' ? 'suspended'
        : (lic.expires_at && new Date(lic.expires_at) <= new Date() ? 'expired' : 'active') };
}
function brandTenantBlocked(brandId) {
    const b = store.one('brands', (x) => x.id === brandId);
    if (!b) return false;
    const tenant = store.one('users', (u) => u.id === b.tenant_id);
    return !!licenseBlock(tenant);
}

function send(res, code, body, headers = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...headers });
    res.end(payload);
}

async function readBody(req) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (raw.length > 1e6) throw new Error('body too large');
    return raw ? JSON.parse(raw) : {};
}

// Saudi time (UTC+3, no DST): all "today" / daily buckets use the Riyadh calendar day.
const RIYADH_MS = 3 * 3600000;
const dayKey = (t) => new Date(new Date(t).getTime() + RIYADH_MS).toISOString().slice(0, 10);
// Single cancelled definition everywhere (dashboard + analytics): platforms
// spell it both 'cancelled' and 'canceled'; exact-match checks counted the
// latter as completed sales.
const isCancelled = (o) => String(o.status || '').includes('cancel');

function brandDashboard(brandId) {
    // Data-trust rule: demo orders NEVER enter headline totals. They are
    // reported separately (demo_today / per-platform demo_*) and labelled.
    const orders = store.find('orders', (o) => o.brand_id === brandId);
    const real = orders.filter((o) => o.demo !== true);
    const demo = orders.filter((o) => o.demo === true);
    const brand = store.one('brands', (b) => b.id === brandId) || {};
    const rates = brand.commission_rates || {};
    const nowMs = Date.now();
    const todayKey = dayKey(nowMs);
    const weekKeys = [];
    for (let i = 6; i >= 0; i--) weekKeys.push(dayKey(nowMs - i * 86400000));
    const today = real.filter((o) => dayKey(o.placed_at) === todayKey);
    const todayOk = today.filter((o) => !isCancelled(o));
    const todayCanc = today.filter(isCancelled);
    const demoToday = demo.filter((o) => dayKey(o.placed_at) === todayKey && !isCancelled(o));
    const byPlatform = {};
    for (const p of PLATFORMS) {
        const po = todayOk.filter((o) => o.platform === p);
        const poCanc = todayCanc.filter((o) => o.platform === p);
        const demoPo = demoToday.filter((o) => o.platform === p);
        const week = real.filter((o) => o.platform === p && !isCancelled(o) && weekKeys.includes(dayKey(o.placed_at)));
        const series = [];
        for (const key of weekKeys) {
            const thatDay = week.filter((o) => dayKey(o.placed_at) === key);
            series.push({ day: key.slice(5), orders: thatDay.length, gross: Math.round(thatDay.reduce((s, o) => s + o.gross, 0) * 100) / 100 });
        }
        const cancelled = real.filter((o) => o.platform === p && isCancelled(o) && Date.now() - new Date(o.placed_at) < 180 * 86400000);
        cancelled.sort((a, b) => String(b.placed_at).localeCompare(String(a.placed_at)));
        const demoCancelled = demo.filter((o) => o.platform === p && isCancelled(o)).length;
        byPlatform[p] = {
            orders: po.length,
            gross: Math.round(po.reduce((s, o) => s + o.gross, 0) * 100) / 100,
            // Today's cancellations per app (real only), so a bad day is
            // visible immediately instead of only in the 7-day analytics.
            today_cancelled: poCanc.length,
            today_all: po.length + poCanc.length,
            today_cancel_rate: (po.length + poCanc.length) ? Math.round((poCanc.length / (po.length + poCanc.length)) * 10000) / 100 : 0,
            today_cancelled_gross: Math.round(poCanc.reduce((s, o) => s + o.gross, 0) * 100) / 100,
            demo: demoPo.length > 0 || demoCancelled > 0,
            demo_orders: demoPo.length,
            demo_gross: Math.round(demoPo.reduce((s, o) => s + o.gross, 0) * 100) / 100,
            week_orders: week.length,
            week_gross: Math.round(week.reduce((s, o) => s + o.gross, 0) * 100) / 100,
            series,
            cancelled: {
                count: cancelled.length,
                gross: Math.round(cancelled.reduce((s, o) => s + o.gross, 0) * 100) / 100,
                demo: false,
                demo_count: demoCancelled,
                recent: cancelled.slice(0, 5).map((o) => ({ id: o.platform_order_id, gross: o.gross, date: dayKey(o.placed_at) })),
            },
        };
    }
    // Net is only shown when it is explainable: computed from the commission
    // rate the merchant entered per app. Apps without a rate are excluded
    // and flagged (net_partial) instead of assuming a hidden 18%.
    let net = 0, netKnownApps = 0, appsWithSales = 0;
    for (const p of PLATFORMS) {
        const v = byPlatform[p];
        if (v.gross <= 0) continue;
        appsWithSales++;
        const rate = rates[p];
        if (rate !== undefined && rate !== null && rate !== '') {
            net += v.gross * (1 - Number(rate) / 100);
            netKnownApps++;
        }
    }
    return {
        commission_rates: rates,
        today_orders: todayOk.length,
        today_gross: Math.round(todayOk.reduce((s, o) => s + o.gross, 0) * 100) / 100,
        today_net: netKnownApps ? Math.round(net * 100) / 100 : null,
        net_partial: netKnownApps < appsWithSales,
        net_known_apps: netKnownApps,
        net_apps_with_sales: appsWithSales,
        today_cancelled: todayCanc.length,
        today_all: today.length,
        today_cancel_rate: today.length ? Math.round((todayCanc.length / today.length) * 10000) / 100 : 0,
        today_cancelled_gross: Math.round(todayCanc.reduce((s, o) => s + o.gross, 0) * 100) / 100,
        demo_today: {
            orders: demoToday.length,
            gross: Math.round(demoToday.reduce((s, o) => s + o.gross, 0) * 100) / 100,
        },
        has_real_today: today.length > 0,
        by_platform: byPlatform,
        menu: store.find('menu_items', (m) => m.brand_id === brandId),
        offers: store.find('offers', (o) => o.brand_id === brandId),
        demo: demo.length > 0,
    };
}

const r2 = (n) => Math.round(n * 100) / 100;
// All-apps analytics for the dashboard / sales / operations / orders sections.
function brandAnalytics(brandId, days, platformFilter, statusFilter, search) {
    const brand = store.one('brands', (b) => b.id === brandId) || {};
    const rates = brand.commission_rates || {};
    const accounts = store.find('platform_accounts', (a) => a.brand_id === brandId);
    const nowMs = Date.now();
    const keys = [];
    for (let i = days - 1; i >= 0; i--) keys.push(dayKey(nowMs - i * 86400000));
    const inWindow = store.find('orders', (o) => o.brand_id === brandId && keys.includes(dayKey(o.placed_at)));
    const all = inWindow.filter((o) => o.demo !== true);
    const demoAll = inWindow.filter((o) => o.demo === true);
    const per = {};
    for (const p of PLATFORMS) {
        const po = all.filter((o) => o.platform === p);
        const demoPo = demoAll.filter((o) => o.platform === p);
        const ok = po.filter((o) => !isCancelled(o));
        const canc = po.filter(isCancelled);
        const acc = accounts.find((a) => a.platform === p);
        const rate = rates[p];
        const hasRate = rate !== undefined && rate !== null && rate !== '';
        const gross = r2(ok.reduce((s, o) => s + o.gross, 0));
        let source = 'not_connected';
        if (po.length) source = 'real';
        else if (demoPo.length) source = 'demo';
        else if (acc) source = acc.status === 'active' && !acc.last_error ? 'real_no_orders' : 'connected_not_working';
        // Sync health: stale when an account that should be pulling has had
        // no successful sync for over 48 hours (e.g. portal-blocked Jahez).
        const lastOk = acc ? (acc.last_success_at || (acc.status === 'active' && !acc.last_error ? acc.last_sync_at : null)) : null;
        const staleHours = acc && acc.status !== 'needs_setup' && acc.status !== 'invalid_credentials'
            ? (lastOk ? Math.floor((Date.now() - new Date(lastOk).getTime()) / 3600000) : null) : null;
        const hours = Array(24).fill(0);
        for (const o of ok) hours[new Date(new Date(o.placed_at).getTime() + RIYADH_MS).getUTCHours()]++;
        per[p] = {
            source, account_status: acc ? acc.status : null, last_error: acc ? acc.last_error || null : null,
            last_sync_at: acc ? acc.last_sync_at || null : null,
            last_success_at: lastOk || null,
            sync_stale: staleHours !== null && staleHours > 48,
            sync_stale_hours: staleHours,
            demo_orders: demoPo.filter((o) => !isCancelled(o)).length,
            demo_gross: r2(demoPo.filter((o) => !isCancelled(o)).reduce((s2, o) => s2 + o.gross, 0)),
            orders: ok.length, cancelled: canc.length, gross,
            cancelled_gross: r2(canc.reduce((s, o) => s + o.gross, 0)),
            net: hasRate ? r2(gross * (1 - Number(rate) / 100)) : null, commission_pct: hasRate ? Number(rate) : null,
            avg_order: ok.length ? r2(gross / ok.length) : 0,
            cancel_rate: po.length ? r2((canc.length / po.length) * 100) : 0,
            hours,
        };
    }
    const series = keys.map((k) => {
        const row = { day: k, orders: 0, gross: 0 };
        for (const p of PLATFORMS) row[p] = 0;
        for (const o of all) if (dayKey(o.placed_at) === k && !isCancelled(o)) { row.orders++; row.gross += o.gross; row[o.platform] += o.gross; }
        row.gross = r2(row.gross);
        for (const p of PLATFORMS) row[p] = r2(row[p]);
        return row;
    });
    const ok = all.filter((o) => !isCancelled(o));
    const gross = r2(ok.reduce((s, o) => s + o.gross, 0));
    // Previous equal-length period, for at-a-glance comparison.
    const prevKeys = [];
    for (let i = days * 2 - 1; i >= days; i--) prevKeys.push(dayKey(nowMs - i * 86400000));
    const prev = store.find('orders', (o) => o.brand_id === brandId && o.demo !== true && prevKeys.includes(dayKey(o.placed_at)));
    const prevOk = prev.filter((o) => !isCancelled(o));
    const prevGross = r2(prevOk.reduce((s2, o) => s2 + o.gross, 0));
    const pctChange = (cur, old) => old > 0 ? r2(((cur - old) / old) * 100) : null;
    const previous = {
        from: prevKeys[0], to: prevKeys[prevKeys.length - 1],
        orders: prevOk.length, gross: prevGross,
        cancelled: prev.length - prevOk.length,
        cancel_rate: prev.length ? r2(((prev.length - prevOk.length) / prev.length) * 100) : 0,
        orders_change_pct: pctChange(ok.length, prevOk.length),
        gross_change_pct: pctChange(gross, prevGross),
    };
    const nets = PLATFORMS.map((p) => per[p].net);
    const wd = Array(7).fill(0);
    for (const o of ok) wd[new Date(new Date(o.placed_at).getTime() + RIYADH_MS).getUTCDay()]++;
    const hours = Array(24).fill(0);
    for (const p of PLATFORMS) per[p].hours.forEach((n, i) => { hours[i] += n; });
    const byStatus = {};
    for (const o of all) byStatus[o.status] = (byStatus[o.status] || 0) + 1;
    let list = all.slice();
    if (platformFilter) list = list.filter((o) => o.platform === platformFilter);
    if (statusFilter === 'cancelled') list = list.filter(isCancelled);
    else if (statusFilter === 'completed') list = list.filter((o) => !isCancelled(o));
    if (search) { const q = String(search).toLowerCase(); list = list.filter((o) => String(o.platform_order_id || '').toLowerCase().includes(q) || String(o.platform || '').includes(q)); }
    list.sort((a, b) => String(b.placed_at).localeCompare(String(a.placed_at)));
    // Customers: anonymous counts only (hashed ids). New = first order we hold for this brand falls in the window.
    const brandOrders = store.find('orders', (o) => o.brand_id === brandId && !isCancelled(o));
    const firstSeen = new Map();
    for (const o of brandOrders) {
        if (!o.customer_hash) continue;
        const t0 = new Date(o.placed_at).getTime();
        if (!firstSeen.has(o.customer_hash) || t0 < firstSeen.get(o.customer_hash)) firstSeen.set(o.customer_hash, t0);
    }
    const winStart = new Date(keys[0] + 'T00:00:00+03:00').getTime();
    const inWin = ok.filter((o) => o.customer_hash && !o.demo);
    const custMap = new Map();
    for (const o of inWin) custMap.set(o.customer_hash, (custMap.get(o.customer_hash) || 0) + 1);
    let newC = 0, retC = 0, repeat = 0;
    for (const [h, n] of custMap) { if (firstSeen.get(h) >= winStart) newC++; else retC++; if (n > 1) repeat++; }
    const realOrders = ok.length;
    const customers = {
        covered_orders: inWin.length, real_orders: realOrders,
        unique: custMap.size, new: newC, returning: retC, repeat_in_period: repeat,
        history_note: 'العميل الجديد = أول طلب له ضمن البيانات المسحوبة (آخر 800 طلب من تويو).',
        by_platform: Object.fromEntries(PLATFORMS.map((p) => {
            const set = new Set(inWin.filter((o) => o.platform === p).map((o) => o.customer_hash));
            return [p, set.size];
        })),
    };
    // Insights: which app brings the most orders, which earns the most after
    // its commission rate, per-app profit/loss shares, and best-selling items
    // when item rows exist. Net/profit stay null without a merchant-entered
    // rate — never assumed.
    const totalNetKnown = nets.some((n) => n !== null) ? r2(nets.reduce((s2, n) => s2 + (n || 0), 0)) : null;
    const share = (v, tot) => tot > 0 ? r2((v / tot) * 100) : 0;
    const apps = PLATFORMS.map((p) => {
        const v = per[p];
        const commission = v.commission_pct === null ? null : r2(v.gross * v.commission_pct / 100);
        return {
            platform: p, orders: v.orders, cancelled: v.cancelled, gross: v.gross,
            commission_pct: v.commission_pct, commission_amount: commission,
            net: v.net, margin_pct: v.commission_pct === null ? null : r2(100 - v.commission_pct),
            avg_order: v.avg_order, cancel_rate: v.cancel_rate, cancelled_gross: v.cancelled_gross,
            orders_share_pct: share(v.orders, ok.length),
            gross_share_pct: share(v.gross, gross),
            net_share_pct: v.net === null || !totalNetKnown ? null : share(v.net, totalNetKnown),
            net_per_order: v.net === null || !v.orders ? null : r2(v.net / v.orders),
        };
    });
    const topBy = (arr, key) => {
        const cand = arr.filter((a) => a[key] !== null && a[key] > 0).sort((x, y) => y[key] - x[key]);
        return cand.length ? cand[0] : null;
    };
    const okIds = new Set(ok.map((o) => o.id));
    const itemRows = store.find('order_items', (it) => okIds.has(it.order_id));
    const itemMap = new Map();
    for (const it of itemRows) {
        const name = String(it.name || it.item_name || '').trim();
        if (!name) continue;
        const cur = itemMap.get(name) || { name, qty: 0, revenue: 0, orders: new Set() };
        cur.qty += Number(it.qty || it.quantity || 1);
        cur.revenue = r2(cur.revenue + Number(it.price || 0) * Number(it.qty || it.quantity || 1));
        cur.orders.add(it.order_id);
        itemMap.set(name, cur);
    }
    const bestSellers = [...itemMap.values()]
        .map((x) => ({ name: x.name, qty: x.qty, revenue: x.revenue, orders: x.orders.size }))
        .sort((a, b) => b.qty - a.qty || b.revenue - a.revenue).slice(0, 10);
    const insights = {
        top_orders_app: topBy(apps, 'orders'),
        top_gross_app: topBy(apps, 'gross'),
        top_profit_app: topBy(apps, 'net'),
        top_margin_app: topBy(apps.filter((a) => a.gross > 0), 'margin_pct'),
        worst_cancel_app: topBy(apps.filter((a) => a.orders + a.cancelled >= 5), 'cancel_rate'),
        apps: apps.slice().sort((a, b) => b.gross - a.gross),
        best_sellers: bestSellers,
        items_available: bestSellers.length > 0,
        total_net_known: totalNetKnown,
    };
    return {
        days, from: keys[0], to: keys[keys.length - 1], customers, previous, insights,
        totals: {
            orders: ok.length, cancelled: all.length - ok.length, orders_all: all.length, gross,
            avg_order: ok.length ? r2(gross / ok.length) : 0,
            cancel_rate: all.length ? r2(((all.length - ok.length) / all.length) * 100) : 0,
            net: nets.some((n) => n !== null) ? r2(nets.reduce((s2, n) => s2 + (n || 0), 0)) : null,
            net_partial: PLATFORMS.some((p) => per[p].gross > 0 && per[p].net === null),
            net_known_apps: nets.filter((n) => n !== null).length,
        },
        demo_summary: {
            orders: demoAll.filter((o) => !isCancelled(o)).length,
            cancelled: demoAll.filter(isCancelled).length,
            gross: r2(demoAll.filter((o) => !isCancelled(o)).reduce((s2, o) => s2 + o.gross, 0)),
        },
        by_platform: per, series, hours, weekdays: wd, by_status: byStatus,
        orders_total: list.length,
        orders: list.slice(0, 50).map((o) => ({ id: o.platform_order_id, platform: o.platform, status: o.status, gross: o.gross, at: o.placed_at, demo: o.demo === true })),
        sections: {
            dashboard: 'ready', sales: 'ready', operations: 'ready', orders: 'ready',
            customers: inWin.length ? 'ready' : 'unavailable', rewards: 'unavailable',
        },
    };
}

// Invoices: one statement per delivery app plus a combined statement, for a
// selectable Riyadh-calendar period. Real orders only; commission/net come
// from the rate the merchant entered (null when no rate, never assumed).
function brandInvoices(brandId, fromKey, toKey) {
    const brand = store.one('brands', (b) => b.id === brandId) || {};
    const rates = brand.commission_rates || {};
    const orders = store.find('orders', (o) => o.brand_id === brandId && o.demo !== true)
        .filter((o) => { const k = dayKey(o.placed_at); return k >= fromKey && k <= toKey; });
    const platforms = PLATFORMS.map((p) => {
        const po = orders.filter((o) => o.platform === p);
        const ok = po.filter((o) => !isCancelled(o));
        const canc = po.filter(isCancelled);
        const gross = r2(ok.reduce((s2, o) => s2 + o.gross, 0));
        const rate = rates[p];
        const hasRate = rate !== undefined && rate !== null && rate !== '';
        const commission = hasRate ? r2(gross * Number(rate) / 100) : null;
        return {
            platform: p, orders: ok.length, gross,
            commission_pct: hasRate ? Number(rate) : null,
            commission_amount: commission,
            net: hasRate ? r2(gross - commission) : null,
            cancelled: canc.length, cancelled_gross: r2(canc.reduce((s2, o) => s2 + o.gross, 0)),
        };
    });
    const withSales = platforms.filter((x) => x.gross > 0);
    const known = withSales.filter((x) => x.net !== null);
    return {
        brand: { id: brand.id, name_ar: brand.name_ar, name_en: brand.name_en || '' },
        from: fromKey, to: toKey, platforms,
        totals: {
            orders: platforms.reduce((s2, x) => s2 + x.orders, 0),
            gross: r2(platforms.reduce((s2, x) => s2 + x.gross, 0)),
            commission_amount: known.length ? r2(known.reduce((s2, x) => s2 + x.commission_amount, 0)) : null,
            net: known.length ? r2(known.reduce((s2, x) => s2 + x.net, 0)) : null,
            net_partial: known.length < withSales.length,
            cancelled: platforms.reduce((s2, x) => s2 + x.cancelled, 0),
            cancelled_gross: r2(platforms.reduce((s2, x) => s2 + x.cancelled_gross, 0)),
        },
    };
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const user = currentUser(req);
    try {
        if (url.pathname === '/api/login' && req.method === 'POST') {
            const { email, password } = await readBody(req);
            const u = store.one('users', (x) => x.email === String(email || '').toLowerCase());
            if (!u || passwordChanges.has(u.id) || !verifyPassword(password || '', u.password_hash)) return send(res, 401, { error: 'invalid_credentials' });
            const block = licenseBlock(u);
            if (block) return send(res, 403, licenseBlockedBody(block, licenseFor(u)));
            const token = randomToken();
            store.insert('sessions', { token, user_id: u.id, expires_at: new Date(Date.now() + 30 * 86400000).toISOString() });
            await store.flush();
            return send(res, 200, { ok: true, role: u.role }, { 'set-cookie': `th_session=${token}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax` });
        }
        if (url.pathname === '/api/logout' && req.method === 'POST') {
            const token = parseCookies(req).th_session;
            if (token) { store.remove('sessions', (s) => s.token === token); await store.flush(); }
            return send(res, 200, { ok: true }, { 'set-cookie': 'th_session=; HttpOnly; Path=/; Max-Age=0' });
        }
        if (url.pathname === '/health') return send(res, 200, { ok: true, at: new Date().toISOString() });

        // Shared check for the import-token routes (env JZ_IMPORT_TOKEN).
        const importTokenOk = (req) => {
            const expected = process.env.JZ_IMPORT_TOKEN || '';
            if (!expected) return 'unconfigured';
            const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
            const ab = Buffer.from(got), bb = Buffer.from(expected);
            return got && ab.length === bb.length && crypto.timingSafeEqual(ab, bb) ? 'ok' : 'bad';
        };

        // Jahez integration webhook (official push path, prepped 2026-12-07,
        // UNTESTED until Jahez registers it): their integration team POSTs
        // order-create / order-update events to a URL + inbound key you give
        // them by email (integration@jahez.net, subject "Integration Request").
        // Auth is a shared key in env JZ_WEBHOOK_KEY, sent as the x-api-key
        // header (x-app-key accepted too). No session cookie involved, so this
        // route sits before the auth gate on purpose.
        if (url.pathname === '/api/webhooks/jahez' && req.method === 'POST') {
            const expected = process.env.JZ_WEBHOOK_KEY || '';
            if (!expected) return send(res, 503, { error: 'webhook_not_configured' });
            const got = String(req.headers['x-api-key'] || req.headers['x-app-key'] || '');
            const a = Buffer.from(got), b = Buffer.from(expected);
            if (!got || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
                return send(res, 401, { error: 'invalid_api_key' });
            }
            let payload;
            try { payload = await readBody(req); } catch { return send(res, 400, { error: 'bad_json' }); }
            const rawOrder = payload && (payload.order || payload.data || payload);
            const mapped = mapApiOrder(rawOrder);
            if (!mapped) return send(res, 400, { error: 'unrecognized_order_payload' });
            // Brand resolution: Jahez tags every order with its branch id. If
            // exactly one brand has a Jahez account, use it; otherwise match
            // the account whose webhook_branch_id equals the payload branch id.
            const jzAccounts = store.find('platform_accounts', (x) => x.platform === 'jahez');
            const branchId = String(rawOrder.branch_id ?? rawOrder.branchId ?? rawOrder.branch ?? '');
            let acc = null;
            if (branchId) acc = jzAccounts.find((x) => String(x.webhook_branch_id || '') === branchId) || null;
            if (!acc) {
                const brandIds = [...new Set(jzAccounts.map((x) => x.brand_id))];
                if (brandIds.length === 1) acc = jzAccounts.find((x) => x.brand_id === brandIds[0]);
            }
            if (!acc) return send(res, 409, { error: 'ambiguous_brand', hint: 'set webhook_branch_id on the Jahez platform account' });
            if (brandTenantBlocked(acc.brand_id)) return send(res, 403, { error: 'license_inactive' });
            // Real data wins: once Jahez pushes a real order, drop the demo
            // orders for this brand+platform so the dashboard stops mixing.
            store.remove('orders', (o) => o.brand_id === acc.brand_id && o.platform === 'jahez' && o.demo);
            const existing = store.one('orders', (o) => o.brand_id === acc.brand_id && o.platform === 'jahez' && o.platform_order_id === mapped.platform_order_id);
            if (existing) {
                store.update('orders', existing.id, { status: mapped.status, gross: mapped.gross || existing.gross, net: mapped.net || existing.net, demo: false });
            } else {
                store.insert('orders', {
                    brand_id: acc.brand_id, platform: 'jahez',
                    platform_order_id: mapped.platform_order_id,
                    status: mapped.status || 'new', gross: mapped.gross || 0,
                    commission_rate: 0, net: mapped.net ?? (mapped.gross || 0),
                    placed_at: mapped.placed_at || new Date().toISOString(), demo: false,
                });
            }
            store.insert('sync_jobs', {
                brand_id: acc.brand_id, platform: 'jahez', type: existing ? 'webhook_update' : 'webhook_create',
                orders: 1, at: new Date().toISOString(),
                raw: JSON.stringify(payload).slice(0, 2000),
            });
            await store.flush();
            return send(res, 200, { ok: true, order: mapped.platform_order_id, action: existing ? 'updated' : 'created' });
        }
        // Owner-only Jahez import (added 2026-12-07). Jahez's portal is
        // Cloudflare-blocked from Render, so the pull runs in the USER's own
        // browser (bookmarklet on his logged-in Jahez portal tab) and posts
        // the raw orders-history rows here. Auth: bearer token from env
        // JZ_IMPORT_TOKEN (import scope only; rotate = change the env var).
        // CORS is opened for the Jahez portal origin only, on this route only.
        if (url.pathname === '/api/import/jahez' && req.method === 'OPTIONS') {
            return send(res, 204, '', {
                'access-control-allow-origin': 'https://restaurant-portal.jahez.net',
                'access-control-allow-methods': 'POST, OPTIONS',
                'access-control-allow-headers': 'content-type, authorization',
                'access-control-max-age': '86400',
            });
        }
        if (url.pathname === '/api/import/jahez' && req.method === 'POST') {
            const cors = { 'access-control-allow-origin': 'https://restaurant-portal.jahez.net' };
            const expected = process.env.JZ_IMPORT_TOKEN || '';
            if (!expected) return send(res, 503, { error: 'import_not_configured' }, cors);
            const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
            const ab = Buffer.from(got), bb = Buffer.from(expected);
            if (!got || ab.length !== bb.length || !crypto.timingSafeEqual(ab, bb)) {
                return send(res, 401, { error: 'invalid_token' }, cors);
            }
            let body;
            try { body = await readBody(req); } catch { return send(res, 400, { error: 'bad_json' }, cors); }
            const rows = Array.isArray(body) ? body
                : Array.isArray(body && body.orders) ? body.orders
                : Array.isArray(body && body.result) ? body.result : [];
            if (!rows.length) return send(res, 400, { error: 'no_orders' }, cors);
            const jzAccounts = store.find('platform_accounts', (x) => x.platform === 'jahez');
            const brandIds = [...new Set(jzAccounts.map((x) => x.brand_id))];
            if (brandIds.length !== 1) return send(res, 409, { error: 'ambiguous_brand', hint: 'exactly one brand must have a Jahez account' }, cors);
            const acc = jzAccounts.find((x) => x.brand_id === brandIds[0]);
            if (brandTenantBlocked(acc.brand_id)) return send(res, 403, { error: 'license_inactive' }, cors);
            let created = 0, updated = 0, skipped = 0;
            store.remove('orders', (o) => o.brand_id === acc.brand_id && o.platform === 'jahez' && o.demo);
            for (const raw of rows) {
                const o = mapJahezPortalOrder(raw);
                if (!o || !o.platform_order_id) { skipped++; continue; }
                const existing = store.one('orders', (x) => x.brand_id === acc.brand_id && x.platform === 'jahez' && x.platform_order_id === o.platform_order_id);
                if (existing) {
                    store.update('orders', existing.id, { status: o.status, gross: o.gross, net: o.net, placed_at: o.placed_at, demo: false });
                    updated++;
                } else {
                    store.insert('orders', {
                        brand_id: acc.brand_id, platform: 'jahez',
                        platform_order_id: o.platform_order_id,
                        status: o.status || 'completed', gross: o.gross || 0,
                        commission_rate: o.commission_rate ?? 0, net: o.net ?? (o.gross || 0),
                        placed_at: o.placed_at || new Date().toISOString(), demo: false,
                    });
                    created++;
                }
            }
            store.insert('sync_jobs', { brand_id: acc.brand_id, platform: 'jahez', type: 'browser_import', orders: created + updated, at: new Date().toISOString() });
            store.update('platform_accounts', acc.id, { status: 'active', last_error: null, last_sync_at: new Date().toISOString(), last_rows: created + updated });
            await store.flush();
            return send(res, 200, { ok: true, created, updated, skipped }, cors);
        }
        // Watcher-facing pull-request queue (generic per platform, added
        // 2026-12-07): the dashboard's sync button creates a request; when
        // the server cannot reach the portal itself (Jahez is Cloudflare-
        // blocked from Render), the approved browser-route watcher picks it
        // up here, pulls the orders through a logged-in portal session,
        // imports them via /api/import/jahez and marks the request complete.
        if (url.pathname === '/api/pull-requests/pending' && req.method === 'GET') {
            const t = importTokenOk(req);
            if (t === 'unconfigured') return send(res, 503, { error: 'import_not_configured' });
            if (t !== 'ok') return send(res, 401, { error: 'invalid_token' });
            const pending = store.find('pull_requests', (p) => p.status === 'pending' && !brandTenantBlocked(p.brand_id))
                .sort((a, b) => String(a.requested_at).localeCompare(String(b.requested_at)))[0] || null;
            return send(res, 200, { pending });
        }
        if (url.pathname === '/api/pull-requests/complete' && req.method === 'POST') {
            const t = importTokenOk(req);
            if (t === 'unconfigured') return send(res, 503, { error: 'import_not_configured' });
            if (t !== 'ok') return send(res, 401, { error: 'invalid_token' });
            let body;
            try { body = await readBody(req); } catch { return send(res, 400, { error: 'bad_json' }); }
            const row = store.one('pull_requests', (p) => p.id === String(body && body.id || ''));
            if (!row) return send(res, 404, { error: 'not_found' });
            store.update('pull_requests', row.id, {
                status: body.ok ? 'done' : 'failed', finished_at: new Date().toISOString(),
                result: { created: Number(body.created) || 0, updated: Number(body.updated) || 0, error: body.error || null },
            });
            await store.flush();
            return send(res, 200, { ok: true });
        }

        if (!url.pathname.startsWith('/api/')) {
            const file = path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname);
            if (file.startsWith(PUBLIC_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
                return send(res, 200, fs.readFileSync(file, 'utf8'), { 'content-type': 'text/html; charset=utf-8' });
            }
            return send(res, 404, { error: 'not_found' });
        }
        if (!user) return send(res, 401, { error: 'auth_required' });
        const sessionBlock = licenseBlock(user);
        if (sessionBlock) return send(res, 403, licenseBlockedBody(sessionBlock, licenseFor(user)));

        if (url.pathname === '/api/me/password' && req.method === 'POST') {
            const headers = { 'cache-control': 'no-store' };
            if (!sameOrigin(req)) return send(res, 403, { error: 'forbidden' }, headers);
            if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
                return send(res, 415, { error: 'json_required' }, headers);
            }
            let body;
            try { body = await readBody(req); } catch { return send(res, 400, { error: 'bad_json' }, headers); }
            const { currentPassword, newPassword } = body || {};
            if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' ||
                currentPassword.length > 256 || newPassword.length < (user.role === 'owner' ? 16 : 10) || newPassword.length > 128 ||
                currentPassword === newPassword) {
                return send(res, 400, { error: 'invalid_password' }, headers);
            }
            if (passwordChanges.has(user.id)) return send(res, 409, { error: 'change_in_progress' }, headers);
            if (currentUser(req)?.id !== user.id || !verifyPassword(currentPassword, user.password_hash)) {
                return send(res, 403, { error: 'incorrect_current_password' }, headers);
            }
            passwordChanges.add(user.id);
            try {
                const changed = { ...user, password_hash: hashPassword(newPassword) };
                await store.flush();
                // Persist both the hash and session revocation atomically before showing success.
                await store.db.batch([
                    { sql: "UPDATE entities SET data = ? WHERE collection = 'users' AND id = ?", args: [JSON.stringify(changed), user.id] },
                    { sql: "DELETE FROM entities WHERE collection = 'sessions' AND json_extract(data, '$.user_id') = ?", args: [user.id] },
                ], 'write');
                user.password_hash = changed.password_hash;
                store.data.sessions = store.data.sessions.filter((session) => session.user_id !== user.id);
            } catch {
                return send(res, 500, { error: 'password_change_failed' }, headers);
            } finally {
                passwordChanges.delete(user.id);
            }
            return send(res, 200, { ok: true }, { ...headers, 'set-cookie': 'th_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax' });
        }

        if (url.pathname === '/api/me') {
            const lic = licenseFor(user);
            return send(res, 200, {
                email: user.email, role: user.role, name: user.name,
                internal_archive: user.internal_archive === true,
                license: publicLicense(lic),
                terms_required: user.role === 'merchant' && !(lic && lic.terms_accepted_at),
            });
        }
        if (url.pathname === '/api/me/terms' && req.method === 'POST') {
            const lic = licenseFor(user);
            if (!lic) return send(res, 400, { error: 'no_license' });
            if (!lic.terms_accepted_at) {
                store.update('licenses', lic.id, { terms_accepted_at: new Date().toISOString() });
                store.insert('audit_log', { actor: user.email, action: 'terms_accepted', tenant_id: user.id });
                await store.flush();
            }
            return send(res, 200, { ok: true, license: publicLicense(store.one('licenses', (l) => l.id === lic.id)) });
        }

        if (url.pathname === '/api/brands' && req.method === 'GET') {
            // Owner is admin-only: no brands on the owner page/API.
            if (user.role === 'owner') return send(res, 200, { brands: [] });
            const brands = store.find('brands', (b) => b.tenant_id === user.id);
            return send(res, 200, { brands });
        }

        // Client onboarding (owner sells a licensed portal per restaurant):
        // creates the tenant login, its license and its first brand. The
        // initial password is owner-chosen or generated and returned ONCE.
        if (url.pathname === '/api/admin/merchants' && req.method === 'POST' && user.role === 'owner') {
            const body = await readBody(req);
            const email = String(body.email || '').trim().toLowerCase();
            if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) return send(res, 400, { error: 'valid_email_required' });
            if (store.one('users', (u) => u.email === email)) return send(res, 409, { error: 'email_exists' });
            let password = body.password ? String(body.password) : '';
            let generated = false;
            if (!password) { password = randomToken().replace(/[^a-zA-Z0-9]/g, '').slice(0, 14); generated = true; }
            if (password.length < 8) return send(res, 400, { error: 'password_min8_required' });
            const days = body.license_days === undefined ? 365 : Number(body.license_days);
            if (!Number.isFinite(days) || days < 1 || days > 3650) return send(res, 400, { error: 'bad_license_days' });
            const maxBrands = Math.min(100, Math.max(1, Number(body.max_brands) || 1));
            const restaurant = String(body.restaurant_name || body.brand_ar || body.name || '').trim().slice(0, 120);
            const merchant = store.insert('users', { email, password_hash: hashPassword(password), role: 'merchant', name: String(body.contact_name || body.name || '').trim().slice(0, 120) });
            const license = store.insert('licenses', {
                tenant_id: merchant.id, restaurant_name: restaurant,
                contact_name: merchant.name, status: 'active',
                starts_at: new Date().toISOString(),
                expires_at: body.expires_at ? new Date(body.expires_at).toISOString() : new Date(Date.now() + days * 86400000).toISOString(),
                max_brands: maxBrands, notes: String(body.notes || '').slice(0, 500), terms_accepted_at: null,
            });
            const brand = store.insert('brands', { key: 'brand_' + merchant.id.slice(-6), name_ar: body.brand_ar || restaurant || 'براند', name_en: body.brand_en || restaurant || 'Brand', factor: 1, tenant_id: merchant.id });
            store.insert('audit_log', { actor: user.email, action: 'client_created', merchant: merchant.email, brand_id: brand.id, expires_at: license.expires_at, max_brands: maxBrands });
            await store.flush();
            return send(res, 200, {
                merchant: { id: merchant.id, email: merchant.email, role: 'merchant', name: merchant.name },
                brand, license: publicLicense(license),
                ...(generated ? { generated_password: password } : {}),
            });
        }

        // Owner-only: list clients with license state and their brands.
        if (url.pathname === '/api/admin/merchants' && req.method === 'GET' && user.role === 'owner') {
            const merchants = store.find('users', (u) => u.role === 'merchant').map((m) => {
                const brands = store.find('brands', (b) => b.tenant_id === m.id);
                const archive = m.internal_archive === true;
                return {
                    id: m.id, email: m.email, name: m.name || '', internal_archive: archive,
                    license: publicLicense(licenseFor(m)),
                    // The owner's buyers list must never expose legacy archive
                    // brand names; only a count is returned for that account.
                    brands: archive ? [] : brands.map((b) => ({ id: b.id, name_ar: b.name_ar, name_en: b.name_en })),
                    brand_count: brands.length,
                };
            });
            return send(res, 200, { merchants });
        }

        // Owner-only: suspend / reactivate / renew / edit a client license.
        const licMatch = url.pathname.match(/^\/api\/admin\/merchants\/([^/]+)\/license$/);
        if (licMatch && req.method === 'PATCH' && user.role === 'owner') {
            const merchant = store.one('users', (u) => u.id === licMatch[1] && u.role === 'merchant');
            if (!merchant) return send(res, 404, { error: 'not_found' });
            let lic = licenseFor(merchant);
            if (!lic) lic = store.insert('licenses', { tenant_id: merchant.id, restaurant_name: merchant.name || '', contact_name: merchant.name || '', status: 'active', starts_at: new Date().toISOString(), expires_at: null, max_brands: 1, notes: '', terms_accepted_at: null });
            const body = await readBody(req);
            if (merchant.internal_archive === true &&
                (body.action === 'suspend' || (body.expires_at !== undefined && body.expires_at))) {
                return send(res, 403, { error: 'internal_archive_protected' });
            }
            const patch = {};
            if (body.action === 'suspend') patch.status = 'suspended';
            else if (body.action === 'activate') patch.status = 'active';
            else if (body.action === 'renew') {
                const days = Number(body.days) || 365;
                if (!Number.isFinite(days) || days < 1 || days > 3650) return send(res, 400, { error: 'bad_license_days' });
                const base = lic.expires_at && new Date(lic.expires_at) > new Date() ? new Date(lic.expires_at).getTime() : Date.now();
                patch.expires_at = new Date(base + days * 86400000).toISOString();
                patch.status = 'active';
            }
            if (body.expires_at !== undefined) patch.expires_at = body.expires_at ? new Date(body.expires_at).toISOString() : null;
            if (body.max_brands !== undefined) patch.max_brands = Math.min(100, Math.max(1, Number(body.max_brands) || 1));
            if (body.notes !== undefined) patch.notes = String(body.notes).slice(0, 500);
            if (body.restaurant_name !== undefined) patch.restaurant_name = String(body.restaurant_name).slice(0, 120);
            if (body.contact_name !== undefined) { patch.contact_name = String(body.contact_name).slice(0, 120); store.update('users', merchant.id, { name: patch.contact_name }); }
            if (!Object.keys(patch).length) return send(res, 400, { error: 'nothing_to_update' });
            store.update('licenses', lic.id, patch);
            if (patch.status === 'suspended') store.remove('sessions', (x) => x.user_id === merchant.id);
            store.insert('audit_log', { actor: user.email, action: 'license_' + (body.action || 'updated'), merchant: merchant.email, patch: { ...patch, notes: undefined } });
            await store.flush();
            return send(res, 200, { ok: true, license: publicLicense(store.one('licenses', (l) => l.id === lic.id)) });
        }

        // Owner-only: reset a client password (returned once, sessions revoked).
        const resetMatch = url.pathname.match(/^\/api\/admin\/merchants\/([^/]+)\/reset-password$/);
        if (resetMatch && req.method === 'POST' && user.role === 'owner') {
            const merchant = store.one('users', (u) => u.id === resetMatch[1] && u.role === 'merchant');
            if (!merchant) return send(res, 404, { error: 'not_found' });
            const body = await readBody(req).catch(() => ({}));
            const password = body && body.password ? String(body.password) : randomToken().replace(/[^a-zA-Z0-9]/g, '').slice(0, 14);
            if (password.length < 8) return send(res, 400, { error: 'password_min8_required' });
            store.update('users', merchant.id, { password_hash: hashPassword(password) });
            store.remove('sessions', (x) => x.user_id === merchant.id);
            store.insert('audit_log', { actor: user.email, action: 'client_password_reset', merchant: merchant.email });
            await store.flush();
            return send(res, 200, { ok: true, generated_password: password });
        }

        // Owner-only: remove a client login, its license, brands and tied data.
        const delMerchMatch = url.pathname.match(/^\/api\/admin\/merchants\/([^/]+)$/);
        if (delMerchMatch && req.method === 'DELETE' && user.role === 'owner') {
            const merchant = store.one('users', (u) => u.id === delMerchMatch[1] && u.role === 'merchant');
            if (!merchant) return send(res, 404, { error: 'not_found' });
            if (merchant.internal_archive === true) return send(res, 403, { error: 'internal_archive_protected' });
            const brands = store.find('brands', (b) => b.tenant_id === merchant.id);
            const brandIds = new Set(brands.map((b) => b.id));
            const count = (col) => store.find(col, (x) => brandIds.has(x.brand_id)).length;
            const removed = {
                user: merchant.email,
                brands: brands.map((b) => b.name_ar || b.name_en),
                platform_accounts: count('platform_accounts'), orders: count('orders'), order_items: count('order_items'),
                menu_items: count('menu_items'), offers: count('offers'), payouts: count('payouts'), ratings: count('ratings'),
                sync_jobs: count('sync_jobs'), reports: count('reports'),
            };
            for (const col of ['platform_accounts', 'orders', 'order_items', 'menu_items', 'offers', 'payouts', 'ratings', 'sync_jobs', 'reports', 'pull_requests']) {
                store.remove(col, (x) => brandIds.has(x.brand_id));
            }
            store.remove('brands', (b) => brandIds.has(b.id));
            store.remove('licenses', (l) => l.tenant_id === merchant.id);
            store.remove('sessions', (x) => x.user_id === merchant.id);
            store.remove('users', (u) => u.id === merchant.id);
            store.insert('audit_log', { actor: user.email, action: 'client_removed', merchant: merchant.email, brands: removed.brands });
            await store.flush();
            return send(res, 200, { ok: true, removed });
        }

        // Self-service: a client adds a brand to their own account. The
        // owner is admin-only and owns no brands.
        if (url.pathname === '/api/brands' && req.method === 'POST') {
            if (user.role === 'owner') return send(res, 403, { error: 'owner_admin_only' });
            const { name_ar, name_en } = await readBody(req);
            if (!name_ar && !name_en) return send(res, 400, { error: 'name_required' });
            if (user.role === 'merchant') {
                const lic = licenseFor(user);
                const mine = store.find('brands', (b) => b.tenant_id === user.id).length;
                if (lic && mine >= (lic.max_brands || 1)) return send(res, 403, { error: 'brand_limit_reached', max_brands: lic.max_brands || 1 });
            }
            const brand = store.insert('brands', {
                key: 'brand_' + randomToken().slice(0, 8),
                name_ar: name_ar || name_en, name_en: name_en || name_ar,
                factor: 1, tenant_id: user.id,
            });
            seedCatalog(store, brand);
            store.insert('audit_log', { actor: user.email, action: 'brand_created', brand_id: brand.id });
            await store.flush();
            return send(res, 200, { brand });
        }

        const canAccess = (brandId) => {
            const b = store.one('brands', (x) => x.id === brandId);
            return b && b.tenant_id === user.id ? b : null;
        };

        const renameMatch = url.pathname.match(/^\/api\/brands\/([^/]+)$/);
        if (renameMatch && req.method === 'PATCH') {
            const brand = canAccess(renameMatch[1]);
            if (!brand) return send(res, 403, { error: 'forbidden' });
            const { name_ar, name_en } = await readBody(req);
            const patch = {};
            if (typeof name_ar === 'string' && name_ar.trim()) patch.name_ar = name_ar.trim().slice(0, 120);
            if (typeof name_en === 'string' && name_en.trim()) patch.name_en = name_en.trim().slice(0, 120);
            if (!Object.keys(patch).length) return send(res, 400, { error: 'name_required' });
            store.update('brands', brand.id, patch);
            store.insert('audit_log', { actor: user.email, action: 'brand_renamed', brand_id: brand.id, to: patch.name_ar || patch.name_en });
            await store.flush();
            return send(res, 200, { brand: store.one('brands', (b) => b.id === brand.id) });
        }

        const invMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/invoices$/);
        if (invMatch && req.method === 'GET') {
            if (!canAccess(invMatch[1])) return send(res, 403, { error: 'forbidden' });
            const validDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(v));
            let from = url.searchParams.get('from'), to = url.searchParams.get('to');
            if (!validDay(from) || !validDay(to)) {
                const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 7));
                to = dayKey(Date.now());
                from = dayKey(Date.now() - (days - 1) * 86400000);
            }
            if (from > to) [from, to] = [to, from];
            return send(res, 200, brandInvoices(invMatch[1], from, to));
        }

        const anMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/analytics$/);
        if (anMatch) {
            if (!canAccess(anMatch[1])) return send(res, 403, { error: 'forbidden' });
            const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 7));
            const pf = PLATFORMS.includes(url.searchParams.get('platform')) ? url.searchParams.get('platform') : null;
            return send(res, 200, brandAnalytics(anMatch[1], days, pf, url.searchParams.get('status'), (url.searchParams.get('q') || '').slice(0, 80)));
        }

        const dashMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/dashboard$/);
        if (dashMatch) {
            if (!canAccess(dashMatch[1])) return send(res, 403, { error: 'forbidden' });
            return send(res, 200, brandDashboard(dashMatch[1]));
        }

        // Weekly reports: list, generate on demand, download.
        const reportsMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/reports$/);
        if (reportsMatch && req.method === 'GET') {
            if (!canAccess(reportsMatch[1])) return send(res, 403, { error: 'forbidden' });
            const reports = store.find('reports', (r) => r.brand_id === reportsMatch[1])
                .sort((a, b) => String(b.week_start).localeCompare(String(a.week_start)))
                .map(({ pdf_base64, ...meta }) => meta);
            return send(res, 200, { reports });
        }
        if (reportsMatch && req.method === 'POST') {
            const brand = canAccess(reportsMatch[1]);
            if (!brand) return send(res, 403, { error: 'forbidden' });
            const report = await generateWeeklyReport(store, brand, previousWeekRange());
            const { pdf_base64, ...meta } = report;
            return send(res, 200, { report: meta });
        }
        const reportDlMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/reports\/([^/]+)\/download$/);
        if (reportDlMatch && req.method === 'GET') {
            if (!canAccess(reportDlMatch[1])) return send(res, 403, { error: 'forbidden' });
            const report = store.one('reports', (r) => r.id === reportDlMatch[2] && r.brand_id === reportDlMatch[1]);
            if (!report) return send(res, 404, { error: 'not_found' });
            const pdf = Buffer.from(report.pdf_base64, 'base64');
            res.writeHead(200, {
                'content-type': 'application/pdf',
                'content-length': pdf.length,
                'content-disposition': `attachment; filename="tahakkum-${report.week_start}.pdf"`,
            });
            return res.end(pdf);
        }

        // Smart report-file import (2026-12-19): works for every app even
        // when its API pull is blocked. The merchant downloads the orders
        // report (CSV/Excel) from the app's portal and uploads it; rows are
        // parsed and merged with dedup into the same orders collection the
        // dashboard/invoices read. Raw file body, ?platform=&filename=.
        const importMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/import-orders$/);
        if (importMatch && req.method === 'GET') {
            if (!canAccess(importMatch[1])) return send(res, 403, { error: 'forbidden' });
            return send(res, 200, '\uFEFF' + SAMPLE_CSV, {
                'content-type': 'text/csv; charset=utf-8',
                'content-disposition': 'attachment; filename="tahakkum-orders-sample.csv"',
            });
        }
        if (importMatch && req.method === 'POST') {
            if (!canAccess(importMatch[1])) return send(res, 403, { error: 'forbidden' });
            const platform = url.searchParams.get('platform');
            if (!PLATFORMS.includes(platform)) return send(res, 400, { error: 'bad_platform', platforms: PLATFORMS });
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
                size += chunk.length;
                if (size > 8 * 1024 * 1024) return send(res, 413, { error: 'file_too_large', message_ar: 'الملف أكبر من 8 ميجا. قسّم التقرير على فترات أصغر.' });
                chunks.push(chunk);
            }
            const buf = Buffer.concat(chunks);
            if (!buf.length) return send(res, 400, { error: 'empty_file', message_ar: 'الملف فارغ.' });
            let parsed;
            try {
                parsed = parseReportFile(buf, url.searchParams.get('filename') || '');
            } catch {
                return send(res, 400, { error: 'unreadable_file', message_ar: 'تعذّرت قراءة الملف. جرّب تصدير التقرير بصيغة CSV أو Excel ‏(xlsx) من بوابة التطبيق.' });
            }
            if (!parsed.ok) {
                const msgs = {
                    headers_not_recognized: 'لم نتعرف على أعمدة التقرير. تأكد أن الملف تقرير طلبات فيه رقم الطلب والتاريخ وإجمالي الطلب، أو نزّل الملف التجريبي وقارن الأعمدة.',
                    no_order_rows: 'الملف مقروء لكن لا توجد فيه صفوف طلبات صالحة.',
                    xls_binary_unsupported: 'صيغة xls القديمة غير مدعومة. صدّر التقرير بصيغة CSV أو xlsx من بوابة التطبيق.',
                };
                return send(res, 400, { error: parsed.reason, message_ar: msgs[parsed.reason] || 'تعذّر استيراد الملف.' });
            }
            const result = mergeImportedOrders(store, importMatch[1], platform, parsed.orders, user.email);
            store.insert('audit_log', { actor: user.email, action: 'file_import', platform, brand_id: importMatch[1], ...result, skipped: parsed.skipped });
            await store.flush();
            return send(res, 200, { ok: true, platform, ...result, skipped: parsed.skipped, columns: parsed.columns });
        }

        const commMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/commission$/);
        if (commMatch && req.method === 'PATCH') {
            if (!canAccess(commMatch[1])) return send(res, 403, { error: 'forbidden' });
            const { platform, rate } = await readBody(req);
            if (!PLATFORMS.includes(platform)) return send(res, 400, { error: 'bad_platform' });
            const brand = store.one('brands', (b) => b.id === commMatch[1]);
            const rates = { ...(brand.commission_rates || {}) };
            if (rate === null || rate === '') delete rates[platform];
            else {
                const n = Number(rate);
                if (!Number.isFinite(n) || n < 0 || n > 100) return send(res, 400, { error: 'bad_rate' });
                rates[platform] = n;
            }
            store.update('brands', brand.id, { commission_rates: rates });
            await store.flush();
            return send(res, 200, { commission_rates: rates });
        }

        const menuAddMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/menu$/);
        if (menuAddMatch && req.method === 'POST') {
            if (!canAccess(menuAddMatch[1])) return send(res, 403, { error: 'forbidden' });
            const { name_ar, price, platform } = await readBody(req);
            if (!name_ar || !PLATFORMS.includes(platform)) return send(res, 400, { error: 'name_and_platform_required', platforms: PLATFORMS });
            const item = store.insert('menu_items', {
                brand_id: menuAddMatch[1], platform,
                name_ar: String(name_ar), price: Number(price) || 0,
                available: true, demo: true,
            });
            await store.flush();
            return send(res, 200, { item });
        }

        const menuMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/menu\/([^/]+)$/);
        if (menuMatch && req.method === 'PATCH') {
            if (!canAccess(menuMatch[1])) return send(res, 403, { error: 'forbidden' });
            const { available } = await readBody(req);
            const item = store.one('menu_items', (m) => m.id === menuMatch[2] && m.brand_id === menuMatch[1]);
            if (!item) return send(res, 404, { error: 'not_found' });
            store.update('menu_items', item.id, { available: !!available });
            await store.flush();
            return send(res, 200, { item: store.one('menu_items', (m) => m.id === item.id) });
        }

        const offersMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/offers$/);
        if (offersMatch && !canAccess(offersMatch[1])) return send(res, 403, { error: 'forbidden' });
        if (offersMatch && req.method === 'POST') {
            const { title_ar, discount_pct } = await readBody(req);
            if (!title_ar) return send(res, 400, { error: 'title_required' });
            const offer = store.insert('offers', { brand_id: offersMatch[1], title_ar, discount_pct: Number(discount_pct) || 0, active: true, demo: true });
            await store.flush();
            return send(res, 200, { offer });
        }
        const offerMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/offers\/([^/]+)$/);
        if (offerMatch && req.method === 'PATCH') {
            if (!canAccess(offerMatch[1])) return send(res, 403, { error: 'forbidden' });
            const { active } = await readBody(req);
            const offer = store.one('offers', (o) => o.id === offerMatch[2] && o.brand_id === offerMatch[1]);
            if (!offer) return send(res, 404, { error: 'not_found' });
            store.update('offers', offer.id, { active: !!active });
            await store.flush();
            return send(res, 200, { offer: store.one('offers', (o) => o.id === offer.id) });
        }

        const accMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/platform-accounts$/);
        if (accMatch && !canAccess(accMatch[1])) return send(res, 403, { error: 'forbidden' });
        if (accMatch && req.method === 'GET') {
            const maskUser = (u) => {
                const v = String(u || '');
                const at = v.indexOf('@');
                if (at > 0) return v.slice(0, 1) + '•••' + v.slice(at);
                return v.length > 2 ? v.slice(0, 1) + '•••' + v.slice(-1) : '•••';
            };
            const accounts = store.find('platform_accounts', (a) => a.brand_id === accMatch[1])
                .map(({ vault_ref, ...safe }) => ({ ...safe, status: safe.platform === 'toyou' && safe.last_error === 'orders_http_403' ? 'needs_setup' : safe.status, username: maskUser(safe.username), password: '••••••••', pending_pull: !!store.one('pull_requests', (p) => p.account_id === safe.id && p.status === 'pending'), connector_supported: ['toyou','hungerstation','jahez'].includes(safe.platform) }));
            return send(res, 200, { accounts });
        }
        const unlinkMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/platform-accounts\/([^/]+)$/);
        if (unlinkMatch && req.method === 'DELETE') {
            if (!canAccess(unlinkMatch[1])) return send(res, 403, { error: 'forbidden' });
            const acc = store.one('platform_accounts', (a) => a.id === unlinkMatch[2] && a.brand_id === unlinkMatch[1]);
            if (!acc) return send(res, 404, { error: 'not_found' });
            store.remove('platform_accounts', (a) => a.id === acc.id);
            store.remove('pull_requests', (r) => r.account_id === acc.id && r.status === 'pending');
            store.insert('audit_log', { actor: user.email, action: 'credential_unlinked', platform: acc.platform, account_id: acc.id });
            await store.flush();
            return send(res, 200, { ok: true });
        }
        const pullReqMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/platform-accounts\/([^/]+)\/pull-request$/);
        if (pullReqMatch && req.method === 'POST') {
            // One on-demand sync button for every connected app (user's ask,
            // 2026-12-07): try the server-side connector right away; when the
            // portal blocks datacenter access (Jahez/Cloudflare today), the
            // request stays pending for the approved browser-route watcher.
            if (!canAccess(pullReqMatch[1])) return send(res, 403, { error: 'forbidden' });
            const acc = store.one('platform_accounts', (a) => a.id === pullReqMatch[2] && a.brand_id === pullReqMatch[1]);
            if (!acc) return send(res, 404, { error: 'not_found' });
            const existingPending = store.one('pull_requests', (p) => p.account_id === acc.id && p.status === 'pending');
            if (existingPending) return send(res, 200, { ok: true, id: existingPending.id, pending: true, already: true });
            const row = store.insert('pull_requests', { brand_id: pullReqMatch[1], account_id: acc.id, platform: acc.platform, status: 'pending', requested_at: new Date().toISOString(), requested_by: user.email });
            await store.flush();
            let result = null;
            try { result = await scheduler.syncAccount(acc, { manual: true }); } catch (e) { result = { ok: false, reason: 'connector_exception' }; }
            if (result && result.ok) {
                const fresh = store.one('platform_accounts', (a) => a.id === acc.id);
                store.update('pull_requests', row.id, { status: 'done', finished_at: new Date().toISOString(), result: { server: true, rows: (fresh && fresh.last_rows) || 0 } });
                await store.flush();
                return send(res, 200, { ok: true, id: row.id, immediate: true, rows: (fresh && fresh.last_rows) || 0 });
            }
            const reason = (result && result.reason) || 'unknown';
            if (reason === 'cloudflare_blocked' || reason === 'portal_unreachable') {
                return send(res, 200, { ok: true, id: row.id, pending: true, reason });
            }
            store.update('pull_requests', row.id, { status: 'failed', finished_at: new Date().toISOString(), result: { error: reason } });
            await store.flush();
            return send(res, 200, { ok: false, id: row.id, reason });
        }
        const syncMatch = url.pathname.match(/^\/api\/brands\/([^/]+)\/platform-accounts\/([^/]+)\/sync$/);
        if (syncMatch && req.method === 'POST') {
            if (!canAccess(syncMatch[1])) return send(res, 403, { error: 'forbidden' });
            const acc = store.one('platform_accounts', (a) => a.id === syncMatch[2] && a.brand_id === syncMatch[1]);
            if (!acc) return send(res, 404, { error: 'not_found' });
            const result = await scheduler.syncAccount(acc, { manual: true });
            const fresh = store.one('platform_accounts', (a) => a.id === acc.id);
            return send(res, 200, { ok: !!(result && result.ok), reason: result && result.reason || null, rows: fresh.last_rows || 0, last_sync_at: fresh.last_sync_at, last_error: fresh.last_error || null });
        }
        if (accMatch && req.method === 'POST') {
            const { platform, username, password } = await readBody(req);
            if (!PLATFORMS.includes(platform) || !username || !password) return send(res, 400, { error: 'bad_request', platforms: PLATFORMS });
            // One linked account per brand+platform: re-posting updates the
            // stored credentials (encrypted) instead of duplicating.
            let acc = store.one('platform_accounts', (a) => a.brand_id === accMatch[1] && a.platform === platform);
            if (acc) {
                store.update('platform_accounts', acc.id, {
                    username: String(username), vault_ref: encryptSecret(password),
                    status: 'pending', consecutive_failures: 0, last_error: null,
                });
                acc = store.one('platform_accounts', (a) => a.id === acc.id);
            } else {
                acc = store.insert('platform_accounts', {
                    brand_id: accMatch[1], platform, username: String(username),
                    vault_ref: encryptSecret(password), status: 'pending', consecutive_failures: 0,
                });
            }
            store.insert('audit_log', { actor: user.email, action: 'credential_stored', platform, account_id: acc.id });
            // Real pull first: try the platform connector (portal login with the
            // merchant's own credentials). On success, store the real orders.
            const readSecret = async (a) => decryptSecret(a.vault_ref);
            let result = { ok: false, reason: 'connector_not_implemented' };
            let pulled = 0;
            let ordersVerified = false;
            try {
                const connector = await getConnector(platform);
                if (connector && connector.login) {
                    result = await connector.login(acc, { readSecret });
                    if (result.ok && result.session && connector.fetchOrders) {
                        const fo = await connector.fetchOrders(acc, { readSecret, session: result.session });
                        ordersVerified = fo.ok;
                        if (!fo.ok) result = { ok: false, reason: fo.reason || 'orders_unavailable' };
                        if (fo.ok && fo.orders && fo.orders.length) {
                            for (const o of fo.orders) {
                                if (store.find('orders', (x) => x.brand_id === accMatch[1] && x.platform === platform && x.platform_order_id === o.platform_order_id).length) continue;
                                store.insert('orders', {
                                    brand_id: accMatch[1], platform,
                                    platform_order_id: o.platform_order_id,
                                    status: o.status || 'completed', gross: o.gross || 0,
                                    commission_rate: o.commission_rate ?? 0.18, net: o.net ?? (o.gross || 0) * 0.82,
                                    placed_at: o.placed_at || new Date().toISOString(), demo: false,
                                });
                                pulled++;
                            }
                            // Real data wins: drop the demo orders for this platform.
                            store.remove('orders', (o) => o.brand_id === accMatch[1] && o.platform === platform && o.demo);
                            store.insert('sync_jobs', { brand_id: accMatch[1], platform, type: 'real_sync', orders: pulled, at: new Date().toISOString() });
                        }
                    }
                }
            } catch (e) {
                result = { ok: false, reason: 'portal_error' };
            }
            // No fabricated demo orders on a failed pull: invented figures
            // mixed into totals destroyed trust in every number. The app
            // card shows its real state (needs_setup / error) instead.
            const status = result.ok ? 'active'
                : result.reason === 'invalid_credentials' ? 'invalid_credentials'
                : result.reason === 'needs_2fa' ? 'needs_2fa'
                : 'needs_setup';
            const linkedAt = new Date().toISOString();
            store.update('platform_accounts', acc.id, { status, last_error: result.ok ? null : result.reason, last_sync_at: linkedAt, last_rows: pulled, ...(ordersVerified ? { last_success_at: linkedAt } : {}) });
            await store.flush();
            const { vault_ref, ...safe } = store.one('platform_accounts', (a) => a.id === acc.id);
            return send(res, 200, { account: { ...safe, username: undefined, connector_supported: ['toyou','hungerstation','jahez'].includes(platform) }, verify: { ok: result.ok, reason: result.reason || null } });
        }

        if (url.pathname === '/api/admin/sync-jobs' && user.role === 'owner') {
            return send(res, 200, { jobs: store.data.sync_jobs.slice(-50).reverse() });
        }

        return send(res, 404, { error: 'not_found' });
    } catch (e) {
        return send(res, 500, { error: 'server_error', detail: String(e.message || e) });
    }
});

server.listen(PORT, () => console.log(`[tahakkum] listening on :${PORT}, data dir ${DATA_DIR}`));
process.on('SIGTERM', () => { scheduler.stop(); server.close(); });
