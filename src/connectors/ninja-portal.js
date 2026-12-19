// Ninja (ananinja) restaurant portal connector (credential-based, server-side).
// Mapped 2026-12-19 from the portal's own JS bundle
// (restaurant-portal.ananinja.com/assets/index-*.js):
//   login:  POST https://admin.ananinja.com/users/login {email, password}
//           -> {jwtToken, refreshToken} (stored in localStorage by the SPA)
//   orders: GET  https://food-vendor-portal.ananinja.com/restaurants/orders
//           header Authorization: Bearer <jwtToken>
//           (paths under /restaurants go to food-vendor-portal, the rest to
//           admin.ananinja.com; responses use a {meta, data:[{id,
//           attributes}]} envelope in the SPA's standard format)
// Unauthenticated probes return 401 "Unauthorized" on both routes, which
// confirms them. Live verification with a real merchant account is still
// pending; diagnostics log response keys only, never values.
// Rules kept: credentials only from vault decryptSecret, never logged.

const AUTH_BASE = process.env.NJ_AUTH_BASE || 'https://admin.ananinja.com';
const API_BASE = process.env.NJ_API_BASE || 'https://food-vendor-portal.ananinja.com';

const STATUS_MAP = {
    delivered: 'completed', completed: 'completed', fulfilled: 'completed',
    cancelled: 'cancelled', canceled: 'cancelled', rejected: 'cancelled', declined: 'cancelled',
    pending: 'new', new: 'new', accepted: 'accepted', preparing: 'accepted',
    ready: 'ready_for_pickup', picked_up: 'picked_up', on_the_way: 'out_for_delivery',
};

export function mapOrder(row) {
    const d = (row && row.attributes) || row || {};
    const rawStatus = String(d.status || d.orderStatus || d.state || '').toLowerCase().replace(/[\s-]+/g, '_');
    const gross = Number(d.total ?? d.grandTotal ?? d.amount ?? d.price ?? d.orderTotal ?? d.subtotal ?? d.totalPrice) || 0;
    const placed = d.createdAt || d.placedAt || d.orderTime || d.created_at || d.timestamp;
    const ts = placed ? new Date(placed) : new Date();
    return {
        platform_order_id: String(d.externalId || d.orderId || (row && row.id) || d.id || d.code || ''),
        status: STATUS_MAP[rawStatus] || rawStatus || 'unknown',
        status_detail: `ninja:${rawStatus || '?'}`,
        gross,
        customer_hash: null,
        commission_rate: 0,
        net: gross,
        placed_at: Number.isNaN(ts.getTime()) ? new Date().toISOString() : ts.toISOString(),
        branch_name: d.branchName || d.restaurantName || d.vendorName || null,
        demo: false,
    };
}

function extractList(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return null;
    for (const k of ['orders', 'items', 'data', 'results', 'content']) {
        if (Array.isArray(data[k])) return data[k];
        if (data[k] && typeof data[k] === 'object') { const n = extractList(data[k]); if (n) return n; }
    }
    return null;
}

export function ninjaPortal() {
    return {
        platform: 'ninja',
        note: 'Credential login + orders via food-vendor-portal mapped from portal bundle; live account verification pending.',

        async login(account, { readSecret }) {
            const password = await readSecret(account);
            let res;
            try {
                res = await fetch(`${AUTH_BASE}/users/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify({ email: account.username, password }),
                });
            } catch (e) {
                return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e) };
            }
            let data = null;
            try { data = await res.json(); } catch { /* non-JSON */ }
            if (res.status === 429) return { ok: false, reason: 'rate_limited' };
            if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 422) {
                return { ok: false, reason: 'invalid_credentials' };
            }
            const d = (data && data.data && data.data.attributes) || data || {};
            const token = d.jwtToken || d.accessToken || d.token;
            if (res.ok && token) {
                return { ok: true, session: { kind: 'ninja_bearer', authToken: String(token).replace(/^Bearer\s+/i, '') } };
            }
            if (res.ok) return { ok: false, reason: 'needs_2fa' };
            return { ok: false, reason: 'portal_unexpected_response', detail: `status ${res.status}` };
        },

        async fetchOrders(account, { session, readSecret } = {}) {
            if ((!session || !session.authToken) && readSecret) {
                const r = await this.login(account, { readSecret });
                if (!r.ok) return { ok: false, reason: r.reason, orders: [] };
                session = r.session;
            }
            if (!session || !session.authToken) return { ok: false, reason: 'no_session', orders: [] };
            const hdr = { Accept: 'application/json', Authorization: `Bearer ${session.authToken}` };
            const attempts = [];
            for (const path of ['/restaurants/orders', '/restaurants/orders/orders-report']) {
                let r;
                try { r = await fetch(`${API_BASE}${path}`, { headers: hdr }); }
                catch (e) { return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e), orders: [] }; }
                if (r.status === 429) return { ok: false, reason: 'rate_limited', orders: [] };
                let data = null;
                try { data = await r.json(); } catch { /* non-JSON */ }
                attempts.push({ p: path, s: r.status, k: data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : [] });
                if (!r.ok) continue;
                const rows = extractList(data);
                if (rows) {
                    const seen = new Set();
                    const orders = rows.map(mapOrder).filter((o) => o.platform_order_id && !seen.has(o.platform_order_id) && seen.add(o.platform_order_id));
                    return { ok: true, orders, detail: JSON.stringify({ via: path, count: orders.length }) };
                }
            }
            const last = attempts[attempts.length - 1];
            const reason = attempts.some((a) => a.s === 401 || a.s === 403) ? 'session_expired' : `orders_http_${last ? last.s : 0}`;
            return { ok: false, reason, detail: JSON.stringify({ ninja_attempts: attempts }), orders: [] };
        },
        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
