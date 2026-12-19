// HungerStation partner portal connector (credential-based, server-side).
// Login observed live on partner-app.hungerstation.com (2026-11-26):
//   POST https://partner-auth.eu.prd.portal.restaurant/auth/v5/login-two-step
//   body {"username": email, "password": password, "type": "password"}
// Wrong credentials render "Please check your email and password.".
// The portal sits behind bot protection, so datacenter IPs may be blocked.
// The endpoint name (two-step) means some accounts may get a second
// verification step; any such signal stops the flow, we never guess codes.
// Orders endpoint mapped 2026-12-19 from the partner portal's own JS
// bundles (orders module): GET {crs}/api/2/deliveries?from=&to=&statuses=
// with crs for Saudi = https://vendor-api-sa.me.restaurant-partners.com/
// and Authorization: Bearer <login token>. Unauthenticated probe returns
// 401 {"code":"unauthorized-error","message":"No token provided"}, which
// confirms the route. Live verification with a real merchant account is
// still pending; diagnostics log response keys only, never values.
// Rules kept: credentials only from vault decryptSecret, never logged.

const AUTH_URL = 'https://partner-auth.eu.prd.portal.restaurant/auth/v5/login-two-step';
const API_BASE = process.env.HS_API_BASE || 'https://vendor-api-sa.me.restaurant-partners.com';

const STATUS_MAP = {
    delivered: 'completed', completed: 'completed', fulfilled: 'completed',
    cancelled: 'cancelled', canceled: 'cancelled', rejected: 'cancelled', declined: 'cancelled',
    pending: 'new', new: 'new', accepted: 'accepted', preparing: 'accepted',
    ready: 'ready_for_pickup', picked_up: 'picked_up', on_the_way: 'out_for_delivery',
};

export function mapDelivery(d) {
    const rawStatus = String(d.status || d.deliveryStatus || d.state || '').toLowerCase().replace(/[\s-]+/g, '_');
    const gross = Number(d.total ?? d.grandTotal ?? d.amount ?? d.price ?? d.orderTotal ?? d.subtotal) || 0;
    const placed = d.createdAt || d.placedAt || d.orderTime || d.created_at || d.timestamp;
    const ts = placed ? new Date(placed) : new Date();
    return {
        platform_order_id: String(d.deliveryId || d.orderId || d.id || d.code || ''),
        status: STATUS_MAP[rawStatus] || rawStatus || 'unknown',
        status_detail: `hungerstation:${rawStatus || '?'}`,
        gross,
        customer_hash: null,
        commission_rate: 0,
        net: gross,
        placed_at: Number.isNaN(ts.getTime()) ? new Date().toISOString() : ts.toISOString(),
        branch_name: d.restaurantName || d.vendorName || d.branchName || null,
        demo: false,
    };
}

function extractList(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return null;
    for (const k of ['deliveries', 'orders', 'items', 'data', 'results', 'content']) {
        if (Array.isArray(data[k])) return data[k];
        if (data[k] && typeof data[k] === 'object') { const n = extractList(data[k]); if (n) return n; }
    }
    return null;
}

export function hungerstationPortal() {
    return {
        platform: 'hungerstation',
        note: 'Credential login + orders via vendor-api deliveries endpoint mapped from portal bundles; live account verification pending.',

        async login(account, { readSecret }) {
            const password = await readSecret(account);
            let res;
            try {
                res = await fetch(AUTH_URL, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify({ username: account.username, password, type: 'password' }),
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
            const d = data || {};
            const token = d.access_token || d.accessToken || d.token || (d.auth && (d.auth.access_token || d.auth.token));
            if (res.ok && token) {
                return { ok: true, session: { kind: 'hs_bearer', authToken: String(token).replace(/^Bearer\s+/i, '') } };
            }
            if (res.ok) {
                // 2xx without a token: a second step (OTP/device check) is likely.
                return { ok: false, reason: 'needs_2fa' };
            }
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
            const from = new Date(Date.now() - 30 * 864e5).toISOString();
            const to = new Date().toISOString();
            const attempts = [];
            for (const path of ['/api/2/deliveries', '/api/2/deliveries-web', '/api/2/deliveries-mobile']) {
                const u = `${API_BASE}${path}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
                let r;
                try { r = await fetch(u, { headers: hdr }); }
                catch (e) { return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e), orders: [] }; }
                if (r.status === 429) return { ok: false, reason: 'rate_limited', orders: [] };
                let data = null;
                try { data = await r.json(); } catch { /* non-JSON */ }
                attempts.push({ p: path, s: r.status, k: data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : [] });
                if (!r.ok) continue;
                const rows = extractList(data);
                if (rows) {
                    const seen = new Set();
                    const orders = rows.map(mapDelivery).filter((o) => o.platform_order_id && !seen.has(o.platform_order_id) && seen.add(o.platform_order_id));
                    return { ok: true, orders, detail: JSON.stringify({ via: path, count: orders.length }) };
                }
            }
            const last = attempts[attempts.length - 1];
            const reason = attempts.some((a) => a.s === 401 || a.s === 403) ? 'session_expired' : `orders_http_${last ? last.s : 0}`;
            return { ok: false, reason, detail: JSON.stringify({ hs_attempts: attempts }), orders: [] };
        },
        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
