// Jahez restaurant portal connector (credential-based, server-side).
// Flow mapped live on restaurant-portal.jahez.net (2026-12-07) with the
// merchant's own branch account:
//   login:  POST https://portal.jahez.net/restaurantalamatlogin.htm
//           form fields {username, password} -> 302 chain ending at
//           restaurant-portal.jahez.net/?token=<JWT> (the SPA strips the
//           token from the URL and keeps it in localStorage; payload carries
//           userId, userType, restaurantId, exp ~30 days).
//   orders: GET  https://restaurant-portal.jahez.net/newOrderApi/new-order/api/v4/restaurant/orders-history
//           ?page=N&pageSize=100&orderId=0&statusId=&deliveryType=<1|2>&branchId=0
//           header Authorization: Bearer <JWT>
//           -> {rowsCount, pages, result:[{orderId, orderDateEpoch,
//              branchName, orderAmount, orderStatusCode, isDelivered,
//              deliveryType, deliveryTypeName}]}
//   status codes (from the portal's own JS): N=New, A=Accepted,
//   F=Out for Delivery, R=Ready for Pickup, P=Picked Up, D=Delivered(?),
//   J=Rejected, T=Timeout (no restaurant answer in 5 min; can still be
//   delivered), C=Canceled. orderDateEpoch is a true Unix ms instant
//   (verified: 1796513198162 = 2026-12-05T23:26:38Z renders on the portal as
//   06-Dec-2026 02:26 Riyadh, UTC+3), so it is stored as-is.
// Known risk: portal.jahez.net is behind aggressive Cloudflare. Datacenter
// IPs get a "Just a moment" challenge instead of the site; when that happens
// login returns reason cloudflare_blocked so the account is marked clearly
// instead of silently failing.
// Rules kept: credentials come only from vault decryptSecret, are never
// logged, and any captcha/2FA signal stops the flow.

const LOGIN_URL = 'https://portal.jahez.net/restaurantalamatlogin.htm';
const API_BASE = 'https://restaurant-portal.jahez.net';
const STATUS_LABELS = {
    N: 'new', A: 'accepted', F: 'out_for_delivery', R: 'ready_for_pickup',
    P: 'picked_up', D: 'delivered', J: 'cancelled', T: 'timeout', C: 'cancelled',
};

function looksLikeCloudflare(status, body) {
    return status === 403 && typeof body === 'string'
        && (body.includes('Just a moment') || body.includes('cf-chl') || body.includes('challenges.cloudflare'));
}

function mergeCookies(jar, res) {
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of set) {
        const pair = String(c).split(';')[0];
        const name = pair.split('=')[0];
        jar.set(name, pair);
    }
}
function cookieHeader(jar) { return [...jar.values()].join('; '); }

// Walk the login redirect chain by hand (fetch redirect:'manual') collecting
// cookies, and return the JWT as soon as it shows up in a Location target.
async function loginForToken(username, password) {
    const jar = new Map();
    let res;
    try {
        res = await fetch(LOGIN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
            body: new URLSearchParams({ username, password }).toString(),
            redirect: 'manual',
        });
    } catch (e) {
        return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e) };
    }
    mergeCookies(jar, res);
    for (let hop = 0; hop < 8; hop++) {
        const loc = res.headers.get('location') || '';
        const m = /[?&#]token=([^&]+)/.exec(loc);
        if (m) return { ok: true, token: m[1] };
        if (res.status >= 300 && res.status < 400 && loc) {
            const next = new URL(loc, res.url || LOGIN_URL).toString();
            try {
                res = await fetch(next, { headers: { Accept: 'text/html', Cookie: cookieHeader(jar) }, redirect: 'manual' });
            } catch (e) {
                return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e) };
            }
            mergeCookies(jar, res);
            continue;
        }
        // Non-redirect response: challenge page, or the login page again with
        // ?error=invalid (bad credentials), or something unexpected.
        let body = '';
        try { body = await res.text(); } catch { /* ignore */ }
        if (looksLikeCloudflare(res.status, body)) return { ok: false, reason: 'cloudflare_blocked' };
        if (res.status === 429) return { ok: false, reason: 'rate_limited' };
        if (/error=invalid/i.test(res.url || '') || /Invalid (email|user name) or password/i.test(body)) {
            return { ok: false, reason: 'invalid_credentials' };
        }
        return { ok: false, reason: 'portal_unexpected_response', detail: `status ${res.status}` };
    }
    return { ok: false, reason: 'token_not_found_in_redirects' };
}

export function mapOrder(o) {
    const code = String(o.orderStatusCode || '').toUpperCase();
    let status = STATUS_LABELS[code] || (code ? code.toLowerCase() : 'unknown');
    if (code === 'T' && o.isDelivered) status = 'completed';
    if (status === 'delivered') status = 'completed';
    if (status === 'cancelled') { /* J and C both count as cancelled */ }
    else if (o.isDelivered && !['new', 'accepted', 'out_for_delivery', 'ready_for_pickup', 'picked_up'].includes(status)) {
        status = 'completed';
    }
    const epoch = Number(o.orderDateEpoch) || Date.now();
    return {
        platform_order_id: String(o.orderId || ''),
        status,
        status_detail: `jahez:${code || '?'}`,
        gross: Number(o.orderAmount) || 0,
        customer_hash: null, // the history API exposes no customer identifier
        commission_rate: 0,  // real rate is entered per brand in Tahakkum
        net: Number(o.orderAmount) || 0,
        placed_at: new Date(epoch).toISOString(),
        branch_name: o.branchName || null,
        demo: false,
    };
}

export function jahezPortal() {
    return {
        platform: 'jahez',
        note: 'Credential login to portal.jahez.net; order history via the portal JSON API (mapped live 2026-12-07).',

        async login(account, { readSecret }) {
            const password = await readSecret(account);
            const r = await loginForToken(account.username, password);
            if (!r.ok) return r;
            return { ok: true, session: { kind: 'jahez_bearer', authToken: r.token } };
        },

        async fetchOrders(account, { session, readSecret } = {}) {
            if ((!session || !session.authToken) && readSecret) {
                const r = await this.login(account, { readSecret });
                if (!r.ok) return { ok: false, reason: r.reason, orders: [] };
                session = r.session;
            }
            if (!session || !session.authToken) return { ok: false, reason: 'no_session', orders: [] };
            const hdr = { Accept: 'application/json', Authorization: `Bearer ${session.authToken}` };
            const SIZE = 100, MAX_PAGES = 50; // 50 x 100 = 5000 newest orders per delivery type
            const all = [];
            for (const deliveryType of [1, 2]) { // 1 = home delivery, 2 = pickup
                for (let page = 1; page <= MAX_PAGES; page++) {
                    const u = `${API_BASE}/newOrderApi/new-order/api/v4/restaurant/orders-history`
                        + `?page=${page}&pageSize=${SIZE}&orderId=0&statusId=&deliveryType=${deliveryType}&branchId=0`;
                    let r;
                    try { r = await fetch(u, { headers: hdr }); }
                    catch (e) { return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e), orders: [] }; }
                    if (r.status === 401) return { ok: false, reason: 'session_expired', orders: [] };
                    if (r.status === 429) return { ok: false, reason: 'rate_limited', orders: [] };
                    if (!r.ok) {
                        let body = '';
                        try { body = await r.text(); } catch { /* ignore */ }
                        if (looksLikeCloudflare(r.status, body)) return { ok: false, reason: 'cloudflare_blocked', orders: [] };
                        return { ok: false, reason: `orders_http_${r.status}`, orders: [] };
                    }
                    let d;
                    try { d = await r.json(); } catch { return { ok: false, reason: 'orders_bad_json', orders: [] }; }
                    const rows = Array.isArray(d && d.result) ? d.result : [];
                    all.push(...rows);
                    const pages = Number(d && d.pages) || 1;
                    if (page >= pages) break;
                }
            }
            const seen = new Set();
            const orders = all.map(mapOrder).filter((o) => o.platform_order_id && !seen.has(o.platform_order_id) && seen.add(o.platform_order_id));
            return { ok: true, orders };
        },

        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
