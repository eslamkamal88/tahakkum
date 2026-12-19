// Keeta merchant portal connector (credential-based, server-side).
// Mapped 2026-12-19 from the portal's own JS bundles
// (merchant.mykeeta.com, "Keeta Manager Portal", Meituan sailorfe pc app):
//   orders: POST https://merchant.mykeeta.com/api/order/getWebOrders
//           body {pageSize, pageNum, ...shop context}
//           Unauthenticated probe returns HTTP 200 with
//           {"code":50103,"message":"passport...can not get token..."},
//           which confirms the route and that auth is Meituan Passport
//           (passport-eu.mykeeta.com) via cookies/token headers set by the
//           passport login flow. That flow is captcha/SMS guarded, so a
//           plain username/password POST cannot complete it server-side;
//           login() therefore reports needs_2fa honestly instead of
//           guessing, and fetchOrders works when a session token/cookie
//           captured from a real portal login is supplied. Diagnostics log
//           response keys/codes only, never values.
// Rules kept: credentials only from vault decryptSecret, never logged.

const API_BASE = process.env.KT_API_BASE || 'https://merchant.mykeeta.com';

const STATUS_MAP = {
    delivered: 'completed', completed: 'completed', fulfilled: 'completed', finished: 'completed',
    cancelled: 'cancelled', canceled: 'cancelled', rejected: 'cancelled', refunded: 'cancelled',
    pending: 'new', new: 'new', accepted: 'accepted', preparing: 'accepted',
    ready: 'ready_for_pickup', picked_up: 'picked_up', on_the_way: 'out_for_delivery',
};

export function mapOrder(d) {
    const rawStatus = String(d.statusDesc || d.status || d.orderStatus || d.state || '').toLowerCase().replace(/[\s-]+/g, '_');
    const gross = Number(d.totalPrice ?? d.payPrice ?? d.total ?? d.amount ?? d.orderTotal ?? d.price) || 0;
    const placed = d.createTime || d.ctime || d.orderTime || d.createdAt || d.placedAt;
    const ts = placed ? new Date(Number(placed) > 1e12 || Number(placed) < 1e11 ? Number(placed) : placed) : new Date();
    return {
        platform_order_id: String(d.orderViewId || d.orderId || d.id || d.order_id || ''),
        status: STATUS_MAP[rawStatus] || rawStatus || 'unknown',
        status_detail: `keeta:${rawStatus || '?'}`,
        gross,
        customer_hash: null,
        commission_rate: 0,
        net: gross,
        placed_at: Number.isNaN(ts.getTime()) ? new Date().toISOString() : ts.toISOString(),
        branch_name: d.shopName || d.poiName || d.branchName || null,
        demo: false,
    };
}

function extractList(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return null;
    for (const k of ['orders', 'list', 'items', 'data', 'results', 'content', 'records']) {
        if (Array.isArray(data[k])) return data[k];
        if (data[k] && typeof data[k] === 'object') { const n = extractList(data[k]); if (n) return n; }
    }
    return null;
}

export function keetaPortal() {
    return {
        platform: 'keeta',
        note: 'Orders via merchant.mykeeta.com/api/order/getWebOrders (passport auth); passport login is captcha/SMS guarded.',

        async login() {
            // Meituan Passport login cannot be completed with a bare
            // username/password POST (captcha/SMS). Stop honestly.
            return { ok: false, reason: 'needs_2fa', detail: 'keeta_passport_login_guarded' };
        },

        async fetchOrders(account, { session, readSecret } = {}) {
            if ((!session || (!session.authToken && !session.cookie)) && readSecret) {
                const r = await this.login(account, { readSecret });
                if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail, orders: [] };
                session = r.session;
            }
            if (!session || (!session.authToken && !session.cookie)) return { ok: false, reason: 'no_session', orders: [] };
            const hdr = { 'Content-Type': 'application/json', Accept: 'application/json' };
            if (session.authToken) hdr.Authorization = `Bearer ${session.authToken}`;
            if (session.cookie) hdr.Cookie = session.cookie;
            const attempts = [];
            const all = [];
            for (let pageNum = 1; pageNum <= 20; pageNum++) {
                let r;
                try {
                    r = await fetch(`${API_BASE}/api/order/getWebOrders`, {
                        method: 'POST', headers: hdr,
                        body: JSON.stringify({ pageSize: 50, pageNum }),
                    });
                } catch (e) { return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e), orders: [] }; }
                if (r.status === 429) return { ok: false, reason: 'rate_limited', orders: [] };
                let data = null;
                try { data = await r.json(); } catch { /* non-JSON */ }
                attempts.push({ p: '/api/order/getWebOrders', s: r.status, code: data && data.code, k: data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : [] });
                if (!r.ok || (data && data.code !== undefined && data.code !== 0)) break;
                const rows = extractList(data);
                if (!rows || !rows.length) break;
                all.push(...rows);
                if (rows.length < 50) break;
            }
            if (all.length || attempts.some((a) => a.s === 200 && (a.code === 0 || a.code === undefined))) {
                const seen = new Set();
                const orders = all.map(mapOrder).filter((o) => o.platform_order_id && !seen.has(o.platform_order_id) && seen.add(o.platform_order_id));
                return { ok: true, orders, detail: JSON.stringify({ via: '/api/order/getWebOrders', count: orders.length }) };
            }
            const authFail = attempts.some((a) => a.s === 401 || a.s === 403 || a.code === 50103);
            return { ok: false, reason: authFail ? 'session_expired' : `orders_http_${attempts.length ? attempts[attempts.length - 1].s : 0}`, detail: JSON.stringify({ keeta_attempts: attempts }), orders: [] };
        },
        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
