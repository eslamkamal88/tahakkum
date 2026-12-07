// Jahez official integration connector (integration-api.jahez.net).
// PREPPED 2026-12-07, UNTESTED against the live API: Jahez issues the Secret
// Key + X-API-Key per restaurant by email (integration@jahez.net, subject
// "Integration Request") and the exact endpoint paths arrive with those keys
// (or via integration-portal.jahez.net). Everything path/header-shaped below
// is env-configurable so turning this on is a config change, not a code
// change:
//   JZ_MODE=api                     select this connector instead of the portal one
//   JZ_API_BASE                     default https://integration-api.jahez.net
//   JZ_API_ORDERS_PATH              default /api/v1/orders (UNCONFIRMED - set
//                                   from Jahez's integration docs when keys arrive)
//   JZ_API_KEY_HEADER               default x-api-key
//   JZ_API_SECRET_HEADER            default secret-key
// Account mapping (reuses the existing connect form + encrypted store):
//   account.username = API key, account secret (vault_ref) = Secret Key.
// Why this exists: portal.jahez.net is behind Cloudflare and blocks
// datacenter IPs, so the portal connector cannot run from Render
// (cloudflare_blocked, observed 2026-12-07). integration-api.jahez.net
// answers API-style responses from servers (verified reachable: API-gateway
// 403 "Missing Authentication Token" without credentials).
// Jahez ALSO offers push: their integration team POSTs new orders and status
// changes to a webhook URL you register with them. That receiver lives in
// server.js at POST /api/webhooks/jahez and is the lower-maintenance path;
// this pull connector is for backfill and for setups that prefer polling.

const API_BASE = process.env.JZ_API_BASE || 'https://integration-api.jahez.net';
const ORDERS_PATH = process.env.JZ_API_ORDERS_PATH || '/api/v1/orders';
const KEY_HEADER = (process.env.JZ_API_KEY_HEADER || 'x-api-key').toLowerCase();
const SECRET_HEADER = (process.env.JZ_API_SECRET_HEADER || 'secret-key').toLowerCase();

// Jahez marketplace order states (docs not public; map tolerantly, keep the
// raw code in status_detail either way).
const STATUS_LABELS = {
    new: 'new', pending: 'new', accepted: 'accepted', preparing: 'accepted',
    ready: 'ready_for_pickup', ready_for_pickup: 'ready_for_pickup',
    out_for_delivery: 'out_for_delivery', picked_up: 'picked_up',
    delivered: 'completed', completed: 'completed',
    cancelled: 'cancelled', canceled: 'cancelled', rejected: 'cancelled',
    failed: 'cancelled', timeout: 'timeout',
};

function firstDefined(...vals) {
    for (const v of vals) if (v !== undefined && v !== null && v !== '') return v;
    return undefined;
}

// Tolerant field mapping: Jahez's exact payload shape is confirmed when the
// keys arrive; until then accept the common variants seen across their
// portal/marketplace JSON.
export function mapApiOrder(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = firstDefined(raw.orderId, raw.order_id, raw.id, raw.orderNumber, raw.order_number);
    if (id === undefined) return null;
    const statusRaw = String(firstDefined(raw.status, raw.orderStatus, raw.orderStatusCode, raw.state, '')).toLowerCase();
    const status = STATUS_LABELS[statusRaw] || (statusRaw ? statusRaw.replace(/\s+/g, '_') : 'unknown');
    const gross = Number(firstDefined(raw.orderAmount, raw.total, raw.totalAmount, raw.amount, raw.grandTotal, 0)) || 0;
    let epoch = firstDefined(raw.orderDateEpoch, raw.createdAtEpoch, raw.created_at_epoch);
    let placed;
    if (epoch) placed = new Date(Number(epoch)).toISOString();
    else {
        const d = firstDefined(raw.createdAt, raw.created_at, raw.orderDate, raw.date, raw.placedAt);
        const t = d ? Date.parse(d) : NaN;
        placed = Number.isNaN(t) ? new Date().toISOString() : new Date(t).toISOString();
    }
    return {
        platform_order_id: String(id),
        status,
        status_detail: `jahez_api:${statusRaw || '?'}`,
        gross,
        customer_hash: null,
        commission_rate: 0,
        net: Number(firstDefined(raw.net, raw.netAmount, gross)) || 0,
        placed_at: placed,
        branch_name: firstDefined(raw.branchName, raw.branch_name, null),
        demo: false,
    };
}

export function extractOrderArray(body) {
    if (Array.isArray(body)) return body;
    if (body && typeof body === 'object') {
        for (const k of ['data', 'result', 'orders', 'items', 'records']) {
            if (Array.isArray(body[k])) return body[k];
            if (body[k] && typeof body[k] === 'object') {
                for (const k2 of ['data', 'result', 'orders', 'items', 'records']) {
                    if (Array.isArray(body[k][k2])) return body[k][k2];
                }
            }
        }
    }
    return [];
}

async function apiFetch(path, headers) {
    let res;
    try {
        res = await fetch(`${API_BASE}${path}`, { headers: { Accept: 'application/json', ...headers } });
    } catch (e) {
        return { ok: false, reason: 'api_unreachable', detail: String(e && e.message || e) };
    }
    if (res.status === 401 || res.status === 403) {
        return { ok: false, reason: 'invalid_credentials', detail: `http ${res.status}` };
    }
    if (res.status === 404) {
        return { ok: false, reason: 'orders_path_unconfirmed', detail: `${path} -> 404 (set JZ_API_ORDERS_PATH from Jahez's docs)` };
    }
    if (res.status === 429) return { ok: false, reason: 'rate_limited' };
    if (!res.ok) return { ok: false, reason: `api_http_${res.status}` };
    let body;
    try { body = await res.json(); }
    catch { return { ok: false, reason: 'api_bad_json' }; }
    return { ok: true, body };
}

export function jahezApi() {
    return {
        platform: 'jahez',
        note: 'Official integration API (integration-api.jahez.net). Prepped 2026-12-07; paths env-configurable until Jahez sends the exact docs with the keys.',

        async login(account, { readSecret }) {
            const secret = await readSecret(account);
            if (!account.username || !secret) return { ok: false, reason: 'invalid_credentials', detail: 'API key (username) or Secret Key (password) missing' };
            const headers = { [KEY_HEADER]: account.username, [SECRET_HEADER]: secret };
            // Probe the orders endpoint: a 200 means the keys work; a 404 means
            // the keys may be fine but the path is unconfirmed.
            const r = await apiFetch(`${ORDERS_PATH}?page=1&pageSize=1`, headers);
            if (!r.ok && r.reason === 'orders_path_unconfirmed') {
                return { ok: true, session: { kind: 'jahez_api_keys', headers }, warning: r.reason };
            }
            if (!r.ok) return r;
            return { ok: true, session: { kind: 'jahez_api_keys', headers } };
        },

        async fetchOrders(account, { session, readSecret } = {}) {
            if (!session || !session.headers) {
                if (!readSecret) return { ok: false, reason: 'no_session', orders: [] };
                const r = await this.login(account, { readSecret });
                if (!r.ok) return { ok: false, reason: r.reason, orders: [] };
                session = r.session;
            }
            const SIZE = 100, MAX_PAGES = 50;
            const all = [];
            for (let page = 1; page <= MAX_PAGES; page++) {
                const r = await apiFetch(`${ORDERS_PATH}?page=${page}&pageSize=${SIZE}`, session.headers);
                if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail, orders: [] };
                const rows = extractOrderArray(r.body);
                all.push(...rows);
                const totalPages = Number(r.body && (r.body.pages || r.body.totalPages || r.body.total_pages)) || 1;
                if (rows.length < SIZE || page >= totalPages) break;
            }
            const seen = new Set();
            const orders = all.map(mapApiOrder)
                .filter((o) => o && o.platform_order_id && !seen.has(o.platform_order_id) && seen.add(o.platform_order_id));
            return { ok: true, orders };
        },

        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
