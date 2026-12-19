// The Chefz merchant portal connector (credential-based, server-side).
// Mapped 2026-12-19 from the public portal pages:
//   portal: https://portal.thechefz.co/ (302 -> /sign-in/login)
//           Yii2 server-rendered app ("The Chefz Portal"), login form
//           POST /sign-in/login with LoginForm[username],
//           LoginForm[password], _csrf-newportal, and a reCAPTCHA
//           Enterprise widget on the page. Authenticated routes such as
//           /order and /dashboard 302 back to /sign-in/login when signed
//           out, which confirms the session-cookie model.
//   The reCAPTCHA on login means a bare username/password POST cannot be
//   relied on server-side; login() attempts the form flow and reports
//   needs_2fa when the captcha/session is not established, instead of
//   guessing. fetchOrders reuses an established session cookie when one
//   is supplied and parses order rows defensively. Diagnostics log
//   status/keys only, never values.
// Rules kept: credentials only from vault decryptSecret, never logged.

const PORTAL = process.env.CZ_PORTAL_BASE || 'https://portal.thechefz.co';

const STATUS_MAP = {
    delivered: 'completed', completed: 'completed', fulfilled: 'completed',
    cancelled: 'cancelled', canceled: 'cancelled', rejected: 'cancelled', declined: 'cancelled',
    pending: 'new', new: 'new', accepted: 'accepted', preparing: 'accepted',
    ready: 'ready_for_pickup', picked_up: 'picked_up', on_the_way: 'out_for_delivery',
};

export function mapOrder(d) {
    const rawStatus = String(d.status || d.orderStatus || d.state || '').toLowerCase().replace(/[\s-]+/g, '_');
    const gross = Number(d.total ?? d.grandTotal ?? d.amount ?? d.price ?? d.orderTotal ?? d.subtotal) || 0;
    const placed = d.createdAt || d.placedAt || d.orderTime || d.created_at || d.date;
    const ts = placed ? new Date(placed) : new Date();
    return {
        platform_order_id: String(d.orderId || d.id || d.code || d.number || ''),
        status: STATUS_MAP[rawStatus] || rawStatus || 'unknown',
        status_detail: `chefz:${rawStatus || '?'}`,
        gross,
        customer_hash: null,
        commission_rate: 0,
        net: gross,
        placed_at: Number.isNaN(ts.getTime()) ? new Date().toISOString() : ts.toISOString(),
        branch_name: d.branchName || d.restaurantName || d.storeName || null,
        demo: false,
    };
}

function extractList(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return null;
    for (const k of ['orders', 'items', 'data', 'results', 'content', 'rows']) {
        if (Array.isArray(data[k])) return data[k];
        if (data[k] && typeof data[k] === 'object') { const n = extractList(data[k]); if (n) return n; }
    }
    return null;
}

function mergeCookies(jar, res) {
    const set = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of set) {
        const pair = String(c).split(';')[0];
        jar.set(pair.split('=')[0], pair);
    }
}

export function chefzPortal() {
    return {
        platform: 'chefz',
        note: 'Yii portal at portal.thechefz.co, session-cookie login with reCAPTCHA; orders via authenticated portal routes.',

        async login(account, { readSecret }) {
            const password = await readSecret(account);
            const jar = new Map();
            let page;
            try {
                page = await fetch(`${PORTAL}/sign-in/login`, { headers: { Accept: 'text/html' } });
            } catch (e) {
                return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e) };
            }
            mergeCookies(jar, page);
            const html = await page.text().catch(() => '');
            const csrf = /name="_csrf-newportal"[^>]*value="([^"]*)"/.exec(html)?.[1]
                || /name="csrf-token"[^>]*content="([^"]*)"/.exec(html)?.[1] || '';
            let res;
            try {
                res = await fetch(`${PORTAL}/sign-in/login`, {
                    method: 'POST', redirect: 'manual',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html',
                        Cookie: [...jar.values()].join('; '),
                    },
                    body: new URLSearchParams({
                        _csrf_newportal: csrf, '_csrf-newportal': csrf,
                        'LoginForm[username]': account.username,
                        'LoginForm[password]': password,
                    }).toString(),
                });
            } catch (e) {
                return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e) };
            }
            mergeCookies(jar, res);
            if (res.status === 429) return { ok: false, reason: 'rate_limited' };
            const loc = res.headers.get('location') || '';
            if (res.status >= 300 && res.status < 400 && loc && !/sign-in\/login/.test(loc)) {
                return { ok: true, session: { kind: 'chefz_cookie', cookie: [...jar.values()].join('; ') } };
            }
            const body = await res.text().catch(() => '');
            if (/recaptcha/i.test(body) || /sign-in\/login/.test(loc)) {
                return { ok: false, reason: 'needs_2fa', detail: 'chefz_login_recaptcha' };
            }
            return { ok: false, reason: 'invalid_credentials' };
        },

        async fetchOrders(account, { session, readSecret } = {}) {
            if ((!session || !session.cookie) && readSecret) {
                const r = await this.login(account, { readSecret });
                if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail, orders: [] };
                session = r.session;
            }
            if (!session || !session.cookie) return { ok: false, reason: 'no_session', orders: [] };
            const hdr = { Accept: 'application/json, text/html', Cookie: session.cookie, 'X-Requested-With': 'XMLHttpRequest' };
            const attempts = [];
            for (const path of ['/order', '/order/index', '/dashboard']) {
                let r;
                try { r = await fetch(`${PORTAL}${path}`, { headers: hdr, redirect: 'manual' }); }
                catch (e) { return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e), orders: [] }; }
                if (r.status === 429) return { ok: false, reason: 'rate_limited', orders: [] };
                const loc = r.headers.get('location') || '';
                let data = null;
                const text = await r.text().catch(() => '');
                try { data = JSON.parse(text); } catch { /* HTML page */ }
                attempts.push({ p: path, s: r.status, k: data && typeof data === 'object' ? Object.keys(data).slice(0, 12) : [] });
                if (/sign-in\/login/.test(loc)) continue;
                if (!r.ok) continue;
                const rows = extractList(data);
                if (rows) {
                    const seen = new Set();
                    const orders = rows.map(mapOrder).filter((o) => o.platform_order_id && !seen.has(o.platform_order_id) && seen.add(o.platform_order_id));
                    return { ok: true, orders, detail: JSON.stringify({ via: path, count: orders.length }) };
                }
            }
            const authFail = attempts.some((a) => a.s === 302 || a.s === 401 || a.s === 403);
            return { ok: false, reason: authFail ? 'session_expired' : 'orders_not_mapped', detail: JSON.stringify({ chefz_attempts: attempts }), orders: [] };
        },
        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
