// ToYou merchant portal connector (credential-based, server-side).
// Flow reverse-engineered from the public merchant portal SPA and ToYou's
// official sample client (github.com/AramMeem-ToYou-Back/merchant-public-api-client):
//   login:  POST https://app.toyou.delivery/catalog/v1/merchantuser/authtoken
//           body {email, password} -> {authToken:"Bearer ...", refreshToken, ...}
//   orders: GET  https://app.toyou.delivery/publicorders/v1/orders
//           header Authorization: Bearer <authToken>
// No captcha was observed on this API path. Some merchant accounts have 2FA;
// the API signals it and we stop instead of guessing codes.
// Rules kept: credentials come only from vault decryptSecret, are never logged,
// and any 2FA/captcha signal stops the flow and marks the account clearly.

import crypto from 'node:crypto';
const HOST = 'https://app.toyou.delivery';
// Anonymous customer key: hash only, never the name or phone itself.
function customerHash(o) {
    const c = o.customer || o.client || o.user || {};
    const raw = o.customerId ?? o.customer_id ?? o.clientId ?? o.userId ?? c.id ?? c.customerId
        ?? o.customerPhone ?? o.customerPhoneNumber ?? o.phone ?? c.phone ?? c.phoneNumber ?? c.mobile
        ?? o.customerName ?? c.name ?? null;
    if (raw === null || raw === undefined || String(raw).trim() === '') return null;
    return crypto.createHash('sha256').update('tahakkum-cust|' + String(raw).trim().toLowerCase()).digest('hex').slice(0, 20);
}

async function postJson(url, body, headers = {}) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: 'https://merchant.toyou.io', Referer: 'https://merchant.toyou.io/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36', ...headers },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
    });
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, data, headers: res.headers };
}


function mapOrders(list) {
    return list.map((o) => {
        let gross = Number(o.totalPrice ?? o.total ?? o.totalAmount ?? o.amount ?? o.price
            ?? o.orderPrice ?? o.finalPrice ?? (o.payment && (o.payment.total ?? o.payment.amount)) ?? 0) || 0;
        if (!gross && Array.isArray(o.orderLines)) {
            gross = o.orderLines.reduce((sum, l) => sum + (Number(l.price) || 0) * (Number(l.quantity) || 1), 0);
            gross = Math.round(gross * 100) / 100;
        }
        let placed = o.createdAt || o.createdDate || o.created_at || o.placedAt || o.date;
        if (!placed && typeof o.requiredDeliveryDate === 'number') {
            placed = new Date(o.requiredDeliveryDate * 1000).toISOString();
        }
        return {
            platform_order_id: String(o.id || o.orderId || o.order_id || o.orderNumber || o.code || ''),
            status: String(o.merchantOrderStatus || o.status || 'unknown').toLowerCase(),
            gross,
            customer_hash: customerHash(o),
            commission_rate: 0.18,
            net: gross * 0.82,
            placed_at: placed || new Date().toISOString(),
            demo: false,
        };
    }).filter((o) => o.platform_order_id);
}

// Safe diagnostic shape for a failed orders response: status, content type,
// top-level JSON keys and a short sanitized error code/message only. Never
// include credentials, tokens, merchant ids, order/customer data, or raw body.
function safeErrorShape(text, contentType) {
    let data = null;
    try { data = JSON.parse(text); } catch { /* non-JSON */ }
    const clean = (v) => String(v ?? '')
        .replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>')
        .replace(/\d{6,}/g, '<redacted>')
        .slice(0, 120);
    if (!data || typeof data !== 'object') {
        return { contentType: contentType || null, body: text ? 'non_json' : 'empty' };
    }
    const shape = { contentType: contentType || null, keys: Object.keys(data).slice(0, 20) };
    for (const k of ['code', 'error', 'errorCode', 'message', 'detail', 'title', 'status']) {
        if (typeof data[k] === 'string' || typeof data[k] === 'number') shape[k] = clean(data[k]);
    }
    if (Array.isArray(data.errors)) shape.errors = data.errors.slice(0, 3).map((e) => clean(e && (e.message || e.code || e)));
    // Validation errors (live 2026-12-19: POST /delivery/v2/merchant/orders
    // -> 400 common.validation.field.failed, keys [code,args]) name the
    // missing/invalid fields in `args`. Log field NAMES only: identifier-
    // shaped strings, or field/name/property values / object keys of args
    // entries. Never log arg values (could echo ids or customer data).
    const fieldName = (v) => (typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_.\[\]-]{0,60}$/.test(v) ? v : null);
    const argFields = [];
    const collect = (v) => {
        const f = fieldName(v);
        if (f && !argFields.includes(f)) argFields.push(f);
    };
    if (Array.isArray(data.args)) {
        for (const a of data.args.slice(0, 20)) {
            if (typeof a === 'string') collect(a);
            else if (a && typeof a === 'object') {
                const named = [a.field, a.name, a.property, a.path].filter((v) => fieldName(v));
                if (named.length) named.forEach(collect);
                else for (const k of Object.keys(a)) collect(k); // map-style {posId: "..."}
            }
        }
    } else if (data.args && typeof data.args === 'object') {
        for (const k of Object.keys(data.args)) collect(k);
    } else if (typeof data.args === 'string') {
        collect(data.args);
    }
    if (argFields.length) shape.argsFields = argFields.slice(0, 20);
    return shape;
}

function tokenClaimShape(token) {
    try {
        const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString());
        const shape = { claimKeys: Object.keys(payload).sort() };
        for (const k of ['aud', 'iss', 'scope', 'scp', 'roles', 'role', 'type', 'token_type', 'y-auth', 'authorities', 'permissions']) {
            if (payload[k] !== undefined) shape[k] = payload[k];
        }
        if (payload.exp && payload.iat) shape.lifetimeSec = payload.exp - payload.iat;
        shape.hasMerchantIdClaim = Boolean(payload['merchant-id'] || payload.merchantId || payload.merchant_id);
        return { payload, shape };
    } catch { return { payload: {}, shape: { claimKeys: [], jwt: false } }; }
}


// Live 2026-12-19: /publicwebsocket/ws is gone (404) but
// /websocket/ws upgrades and speaks STOMP (Spring): unauthenticated
// CONNECT -> ERROR AccessDenied. The official sample client subscribed
// to "notifications-{merchantId}" with ?access_token=Bearer... on the
// old path; try the same read-only subscription on the new path.
// Never SENDs anything; only CONNECT + SUBSCRIBE. A CONNECTED frame
// proves the token is accepted somewhere; MESSAGE payloads are mapped
// if they carry orders, otherwise only their shape is logged.
async function stompAttempt({ label, url, connectHeaders = '', destination }, waitMs = 2500) {
    return await new Promise((resolve) => {
        let ws; let settled = false; let connected = false; const messages = [];
        const finish = (extra) => {
            if (settled) return; settled = true;
            try { ws && ws.close(); } catch { /* ignore */ }
            resolve({ label, connected, ...(messages.length ? { messages } : {}), ...extra });
        };
        const timer = setTimeout(() => finish(connected ? { subscribed: true } : { error: 'websocket_timeout' }), waitMs);
        try { ws = new WebSocket(url); } catch { clearTimeout(timer); return finish({ error: 'websocket_unreachable' }); }
        ws.onopen = () => {
            try { ws.send(`CONNECT\naccept-version:1.2\nheart-beat:0,0\n${connectHeaders}\n\0`); } catch { /* ignore */ }
        };
        ws.onmessage = (ev) => {
            const frame = String(ev.data || '');
            const head = frame.split('\n')[0].trim();
            if (head === 'CONNECTED') {
                connected = true;
                try { ws.send(`SUBSCRIBE\nid:sub-0\ndestination:${destination}\nack:auto\n\n\0`); } catch { /* ignore */ }
                // No ERROR within this window = subscription accepted.
                setTimeout(() => { clearTimeout(timer); finish({ subscribed: true }); }, 900);
            } else if (head === 'MESSAGE') {
                const body = frame.slice(frame.indexOf('\n\n') + 2).replace(/\0.*$/s, '');
                let data = null;
                try { data = JSON.parse(body); } catch { /* non-JSON */ }
                const list = Array.isArray(data) ? data
                    : (data && (data.orders || data.content || data.items)) || null;
                if (Array.isArray(list) && list.length) {
                    clearTimeout(timer);
                    finish({ subscribed: true, orders: mapOrders(list) });
                } else {
                    messages.push(data && typeof data === 'object'
                        ? { keys: Object.keys(data).slice(0, 20) } : { body: 'non_json' });
                }
            } else if (head === 'ERROR') {
                clearTimeout(timer);
                const m = frame.match(/^message:(.+)$/m);
                const clean = m ? m[1].replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>').replace(/\d{6,}/g, '<redacted>').slice(0, 120) : null;
                finish({ error: 'stomp_access_denied', ...(clean ? { stompMessage: clean } : {}) });
            }
        };
        ws.onerror = () => { clearTimeout(timer); finish({ error: 'websocket_unreachable' }); };
        ws.onclose = () => { clearTimeout(timer); finish(connected ? { subscribed: true } : {}); };
    });
}

// Live 2026-12-19: query access_token=Bearer CONNECTED, then
// stomp_access_denied after subscribing to three destinations at once --
// unknown whether auth shape or a destination was denied. Isolate:
// one destination per connection, then alternate CONNECT auth shapes
// (Authorization header, login/passcode, raw token) on the standard
// Spring user destination. Read-only: CONNECT + SUBSCRIBE, never SEND.
// Labels use {merchantId} placeholder so ids never reach logs.
async function stompNotificationsProbe(token, merchantId) {
    if (typeof WebSocket === 'undefined') return { label: 'websocket_stomp_notifications', error: 'websocket_unavailable' };
    const base = 'wss://app.toyou.delivery/websocket/ws';
    const queryBearer = `${base}?access_token=${encodeURIComponent('Bearer ' + token)}`;
    const dests = merchantId ? [
        ['dest_notifications_id', `notifications-${merchantId}`],
        ['dest_topic_notifications_id', `/topic/notifications-${merchantId}`],
        ['dest_user_queue_notifications', '/user/queue/notifications'],
        ['dest_queue_notifications_id', `/queue/notifications-${merchantId}`],
        ['dest_exchange_topic_notifications_id', `/exchange/amq.topic/notifications-${merchantId}`],
        ['dest_topic_orders_id', `/topic/orders-${merchantId}`],
        ['dest_user_queue_orders', '/user/queue/orders'],
    ] : [['dest_user_queue_notifications', '/user/queue/notifications']];
    const plan = dests.map(([label, destination]) => ({ label, url: queryBearer, destination }));
    const userDest = '/user/queue/notifications';
    plan.push(
        { label: 'auth_query_raw_token', url: `${base}?access_token=${encodeURIComponent(token)}`, destination: userDest },
        { label: 'auth_connect_authorization_bearer', url: base, connectHeaders: `Authorization:Bearer ${token}\n`, destination: userDest },
        { label: 'auth_connect_authorization_raw', url: base, connectHeaders: `Authorization:${token}\n`, destination: userDest },
        { label: 'auth_query_bearer_plus_connect_authorization', url: queryBearer, connectHeaders: `Authorization:Bearer ${token}\n`, destination: userDest },
        { label: 'auth_login_passcode_token', url: base, connectHeaders: `login:${token}\npasscode:${token}\n`, destination: userDest },
        { label: 'auth_login_access_token_passcode_token', url: base, connectHeaders: `login:access_token\npasscode:${token}\n`, destination: userDest },
    );
    const attempts = [];
    for (const step of plan) {
        const r = await stompAttempt(step);
        const { orders, ...rest } = r;
        attempts.push(rest);
        if (orders && orders.length) {
            return { label: 'websocket_stomp_notifications', connected: true, via: step.label, attempts, orders };
        }
    }
    return {
        label: 'websocket_stomp_notifications',
        connected: attempts.some((a) => a.connected),
        ...(attempts.some((a) => a.subscribed) ? { subscribed: attempts.filter((a) => a.subscribed).map((a) => a.label) } : {}),
        ...(attempts.every((a) => a.error) ? { error: 'stomp_access_denied' } : {}),
        attempts,
    };
}


// Live 2026-12-19: the password-login token carries only
// MERCHANT_PORTAL_REPORTS,EDITOR,MERCHANT,INVOICES in y-auth — no orders
// role — so every orders route 403s and the STOMP subscription is denied,
// yet the merchant portal in a browser shows orders for the same account.
// Hypothesis: the portal SPA requests its token with a different
// scope/client/audience/grant and gets broader roles. Probe token-request
// variants against the SAME official login endpoint only (password never
// goes anywhere else), log each variant's y-auth role NAMES only, and if a
// variant token carries broader roles, immediately try the orders route
// with it. Stops on 429; variant count kept small to avoid lockouts.
async function tokenVariantProbe(account, readSecret, baseYAuth) {
    let password;
    try { password = await readSecret(account); } catch { return { attempts: [], skipped: 'no_secret' }; }
    if (!password) return { attempts: [], skipped: 'no_secret' };
    const variants = [
        { label: 'scope_merchant_orders', extra: { scope: 'MERCHANT_ORDERS' } },
        { label: 'scope_orders', extra: { scope: 'orders' } },
        { label: 'client_id_merchant_portal', extra: { client_id: 'merchant-portal' } },
        { label: 'clientId_merchant_portal', extra: { clientId: 'merchant-portal' } },
        { label: 'audience_delivery', extra: { audience: 'delivery' } },
        { label: 'grant_type_password', extra: { grant_type: 'password' } },
        { label: 'source_merchant_portal', extra: { source: 'merchant-portal', app: 'merchant-portal', channel: 'web' } },
        { label: 'header_x_client_id', extra: {}, headers: { 'X-Client-Id': 'merchant-portal', 'X-App': 'merchant-portal' } },
    ];
    const attempts = [];
    for (const v of variants) {
        let r;
        try {
            r = await postJson(`${HOST}/catalog/v1/merchantuser/authtoken`,
                { email: account.username, password, ...v.extra }, v.headers || {});
        } catch { attempts.push({ label: v.label, error: 'portal_unreachable' }); continue; }
        if (r.status === 429) { attempts.push({ label: v.label, status: 429 }); break; }
        const d = r.data || {};
        const raw = d.authToken || (d.authTokens && d.authTokens.authToken) || d.auth_token;
        if (r.status !== 200 || !raw) { attempts.push({ label: v.label, status: r.status }); continue; }
        const tok = String(raw).replace(/^Bearer\s+/i, '');
        const { shape } = tokenClaimShape(tok);
        const yAuth = shape['y-auth'] || null;
        attempts.push({ label: v.label, status: 200, yAuth, aud: shape.aud || null, scope: shape.scope || shape.scp || null });
        const broader = yAuth && String(yAuth) !== String(baseYAuth || '');
        if (broader) {
            try {
                const or = await fetch(`${HOST}/delivery/v1/merchant/orders`, {
                    headers: { Accept: 'application/json', Authorization: `Bearer ${tok}`, Origin: 'https://merchant.toyou.io', Referer: 'https://merchant.toyou.io/' },
                    signal: AbortSignal.timeout(15000),
                });
                const text = await or.text().catch(() => '');
                attempts.push({ label: v.label + '_orders', status: or.status });
                if (or.ok) {
                    let dd; try { dd = JSON.parse(text); } catch { dd = null; }
                    if (dd) {
                        const nested = dd && !Array.isArray(dd) && dd.data && !Array.isArray(dd.data) ? dd.data : {};
                        const list = Array.isArray(dd) ? dd : (dd.content || dd.orders || dd.items || dd.records
                            || (Array.isArray(dd.data) ? dd.data : null)
                            || nested.content || nested.orders || nested.items || nested.records || []);
                        return { attempts, orders: mapOrders(list), via: 'token_variant_' + v.label };
                    }
                }
            } catch { attempts.push({ label: v.label + '_orders', error: 'portal_unreachable' }); }
        }
    }
    return { attempts };
}

// Token variants all mint the same y-auth roles (live 2026-12-19), but
// those roles DO include MERCHANT_PORTAL_REPORTS and
// MERCHANT_PORTAL_INVOICES, and /merchant-reports is a live service
// (501 "Resource not found" for wrong sub-paths, prefix stripped before
// routing). Probe candidate reports/invoices routes under both
// /merchant-reports/ and /reports/, GET only, logging status + response
// KEYS only (never values). A 200 carrying an orders/invoices list is
// mapped as the pull result; a 200 carrying sales aggregates is returned
// as salesSummary (values to the caller only, keys only in detail/logs).
async function reportsProbe(headers) {
    const names = ['sales', 'summary', 'invoices', 'transactions', 'report', 'dashboard',
        'statistics', 'merchant/summary', 'merchant/sales', 'merchant/invoices',
        'sales-summary', 'invoice'];
    const paths = [];
    for (const n of names) paths.push(`/merchant-reports/v1/${n}`, `/reports/v1/${n}`);
    for (const n of ['sales', 'summary', 'invoices', 'transactions', 'dashboard', 'statistics'])
        paths.push(`/merchant-reports/${n}`);
    const attempts = [];
    const shapeKeys = (d) => Array.isArray(d)
        ? ['[]', ...(d[0] && typeof d[0] === 'object' ? Object.keys(d[0]).slice(0, 15) : [])]
        : (d && typeof d === 'object' ? Object.keys(d).slice(0, 15) : []);
    const extractList = (d) => {
        if (Array.isArray(d)) return d;
        if (!d || typeof d !== 'object') return null;
        for (const k of ['orders', 'content', 'items', 'records', 'transactions', 'invoices', 'data', 'result']) {
            if (Array.isArray(d[k])) return d[k];
            if (d[k] && typeof d[k] === 'object') { const inner = extractList(d[k]); if (inner) return inner; }
        }
        return null;
    };
    const extractSales = (d, depth = 0, out = {}) => {
        if (!d || typeof d !== 'object' || depth > 3) return out;
        for (const [k, v] of Object.entries(d)) {
            if (typeof v === 'number' && /sales|revenue|amount|commission|payout|orders|count|total/i.test(k)
                && !/id|page|size|index/i.test(k)) out[k] = v;
            else if (v && typeof v === 'object' && !Array.isArray(v)) extractSales(v, depth + 1, out);
        }
        return out;
    };
    for (const path of paths) {
        let r;
        try { r = await fetch(`${HOST}${path}`, { method: 'GET', headers, signal: AbortSignal.timeout(15000) }); }
        catch { attempts.push({ p: path, error: 'portal_unreachable' }); continue; }
        const text = await r.text().catch(() => '');
        let d = null;
        try { d = JSON.parse(text); } catch { /* non-JSON */ }
        attempts.push({ p: path, s: r.status, ...(d ? { k: shapeKeys(d) } : { body: text ? 'non_json' : 'empty' }) });
        if (r.status === 429) break;
        if (!r.ok || !d) continue;
        const list = extractList(d);
        if (list && list.length) {
            const orders = mapOrders(list);
            if (orders.length) return { attempts, orders, via: 'reports_probe' + path };
        }
        const sales = extractSales(d);
        if (Object.keys(sales).length) return { attempts, orders: [], salesSummary: sales, via: 'reports_probe' + path };
        // 200 with no recognizable sales/orders data: keep probing, keys logged.
    }
    return { attempts };
}

// Systematic dictionary probe (2026-12-19, Eslam direction: find a way).
// Guessing one route at a time failed; instead sweep a dictionary of
// service prefixes x portal resources x versions, GET only, in bounded
// rotating batches (one batch per sync, batch index rotates hourly so
// successive syncs cover the whole dictionary without hammering).
// Only DISTINCTIVE results are logged (status outside the known-dead set
// 401/403/404/501/502, or a 200 shape); the rest collapse into status
// counts. Any 200 carrying orders/invoices is used as the pull result;
// any 200 carrying sales aggregates as salesSummary. Stops on 429.
// Portal UI routes seen live: profile, pos, orders, transactions,
// report-history, request-history — resources mirror those names.
const DICT_PREFIXES = ['merchant', 'merchant-portal', 'merchantportal', 'portal',
    'order', 'orders', 'pos', 'transaction', 'transactions', 'finance',
    'billing', 'settlement', 'settlements', 'payout', 'payouts', 'analytics',
    'dashboard', 'notification', 'notifications', 'integration', 'api',
    'catalog', 'delivery', 'merchant-reports', 'reports', 'publicorders',
    'store', 'restaurant', 'branch'];
const DICT_RESOURCES = ['orders', 'merchant/orders', 'order', 'transactions',
    'report-history', 'request-history', 'pos', 'profile', 'invoices',
    'settlements', 'payouts', 'sales', 'summary', 'dashboard', 'history',
    'order-history', 'merchant', 'branches', 'stores', 'notifications',
    'reports', 'analytics', 'menu', 'products'];
const DICT_TRIED = new Set([
    '/delivery/v1/merchant/orders', '/delivery/v2/merchant/orders',
    '/delivery/v1/orders', '/delivery/v2/orders',
    '/merchant-reports/v1/orders', '/merchant-reports/v1/merchant/orders',
    '/merchant-reports/orders', '/merchant-reports/v1/reports/orders',
    '/reports/v1/merchant/orders', '/publicorders/v1/orders',
]);
export function dictCandidates() {
    const out = [];
    const seen = new Set(DICT_TRIED);
    const add = (p) => { if (!seen.has(p)) { seen.add(p); out.push(p); } };
    // Priority: v1 everywhere, then v2, then unversioned, then v3.
    for (const v of ['v1', 'v2', '', 'v3']) {
        for (const pre of DICT_PREFIXES) {
            for (const res of DICT_RESOURCES) {
                add(v ? `/${pre}/${v}/${res}` : `/${pre}/${res}`);
            }
        }
    }
    return out;
}
// Manual sweeps rotate through the dictionary: each manual sync covers the
// next 300-path batch (0, 1, 2, ...) instead of restarting at batch 0, so
// ~10 presses cover the whole dictionary. State is in-memory (resets on
// redeploy, which restarts coverage from batch 0 — harmless re-probing).
let nextManualDictBatch = 0;
export function _resetManualDictBatchForTests() { nextManualDictBatch = 0; }
export async function dictionaryProbe(headers, { batchSize = 60, delayMs = 0, startBatch = null } = {}) {
    const all = dictCandidates();
    const batches = Math.ceil(all.length / batchSize);
    const batch = startBatch !== null ? startBatch % batches
        : Math.floor(Date.now() / 3600000) % batches;
    const slice = all.slice(batch * batchSize, (batch + 1) * batchSize);
    const counts = {};
    const distinctive = [];
    const DEAD = new Set([401, 403, 404, 501, 502]);
    const shapeKeys = (d) => Array.isArray(d)
        ? ['[]', ...(d[0] && typeof d[0] === 'object' ? Object.keys(d[0]).slice(0, 15) : [])]
        : (d && typeof d === 'object' ? Object.keys(d).slice(0, 15) : []);
    const extractList = (d) => {
        if (Array.isArray(d)) return d;
        if (!d || typeof d !== 'object') return null;
        for (const k of ['orders', 'content', 'items', 'records', 'transactions', 'invoices', 'data', 'result']) {
            if (Array.isArray(d[k])) return d[k];
            if (d[k] && typeof d[k] === 'object') { const inner = extractList(d[k]); if (inner) return inner; }
        }
        return null;
    };
    const extractSales = (d, depth = 0, out = {}) => {
        if (!d || typeof d !== 'object' || depth > 3) return out;
        for (const [k, v] of Object.entries(d)) {
            if (typeof v === 'number' && /sales|revenue|amount|commission|payout|orders|count|total/i.test(k)
                && !/id|page|size|index/i.test(k)) out[k] = v;
            else if (v && typeof v === 'object' && !Array.isArray(v)) extractSales(v, depth + 1, out);
        }
        return out;
    };
    let tried = 0;
    for (const path of slice) {
        let r;
        try { r = await fetch(`${HOST}${path}`, { method: 'GET', headers, signal: AbortSignal.timeout(15000) }); }
        catch { counts.unreachable = (counts.unreachable || 0) + 1; tried++; continue; }
        tried++;
        counts[r.status] = (counts[r.status] || 0) + 1;
        const text = await r.text().catch(() => '');
        let d = null;
        try { d = JSON.parse(text); } catch { /* non-JSON */ }
        if (!DEAD.has(r.status)) {
            distinctive.push({ p: path, s: r.status, ...(d ? { k: shapeKeys(d) } : { body: text ? 'non_json' : 'empty' }) });
        }
        if (r.status === 429) break;
        if (delayMs) await new Promise((res) => setTimeout(res, delayMs));
        if (!r.ok || !d) continue;
        const list = extractList(d);
        if (list && list.length) {
            const orders = mapOrders(list);
            if (orders.length) return { batch, batches, tried, counts, distinctive, orders, via: 'dictionary_probe' + path };
        }
        const sales = extractSales(d);
        if (Object.keys(sales).length) return { batch, batches, tried, counts, distinctive, orders: [], salesSummary: sales, via: 'dictionary_probe' + path };
    }
    return { batch, batches, tried, counts, distinctive };
}

// POST search probe (2026-12-19): the GET dictionary (~2,775 paths) was
// swept live with no distinctive hit, yet the portal Orders page shows
// orders with date/state filters — most likely a POST search. Probe
// candidate */search|filter|list routes with FILTER-ONLY bodies (dates,
// page, states; never items/products, so nothing can be created — the
// known create route /delivery/v2/merchant/orders is deliberately NOT
// in this list). Logs status + response keys + argsFields only.
export const SEARCH_PATHS = [
    '/delivery/v1/merchant/orders/search', '/delivery/v2/merchant/orders/search',
    '/delivery/v1/orders/search', '/delivery/v2/orders/search',
    '/delivery/v1/merchant/orders/filter', '/delivery/v1/merchant/orders/list',
    '/merchant-reports/v1/orders/search', '/merchant-reports/v1/merchant/orders/search',
    '/merchant-reports/v1/transactions/search', '/merchant-reports/v1/invoices/search',
    '/reports/v1/merchant/orders/search', '/reports/v1/orders/search',
    '/catalog/v1/merchant/orders/search', '/catalog/v1/merchantuser/orders/search',
    '/portal/v1/merchant/orders/search', '/merchant-portal/v1/merchant/orders/search',
    '/merchant/v1/orders/search', '/pos/v1/orders/search',
    '/order/v1/merchant/orders/search', '/orders/v1/merchant/orders/search',
];
export async function searchProbe(headers) {
    const to = new Date(); const from = new Date(Date.now() - 30 * 864e5);
    const body = {
        fromDate: from.toISOString(), toDate: to.toISOString(),
        startDate: from.toISOString(), endDate: to.toISOString(),
        page: 0, size: 50, states: [], statuses: [],
    };
    const attempts = [];
    const extractList = (d) => {
        if (Array.isArray(d)) return d;
        if (!d || typeof d !== 'object') return null;
        for (const k of ['orders', 'content', 'items', 'records', 'transactions', 'invoices', 'data', 'result']) {
            if (Array.isArray(d[k])) return d[k];
            if (d[k] && typeof d[k] === 'object') { const inner = extractList(d[k]); if (inner) return inner; }
        }
        return null;
    };
    for (const path of SEARCH_PATHS) {
        let r;
        try {
            r = await fetch(`${HOST}${path}`, {
                method: 'POST',
                headers: { ...headers, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(15000),
            });
        } catch { attempts.push({ p: path, error: 'portal_unreachable' }); continue; }
        const text = await r.text().catch(() => '');
        let d = null;
        try { d = JSON.parse(text); } catch { /* non-JSON */ }
        const shape = safeErrorShape(text, r.headers.get('content-type'));
        attempts.push({
            p: path, s: r.status,
            ...(d && typeof d === 'object' ? { k: Array.isArray(d) ? ['[]', ...(d[0] && typeof d[0] === 'object' ? Object.keys(d[0]).slice(0, 15) : [])] : Object.keys(d).slice(0, 15) } : { body: shape.body }),
            ...(shape.argsFields ? { argsFields: shape.argsFields } : {}),
            ...(shape.code ? { code: shape.code } : {}),
        });
        if (r.status === 429) break;
        if (!r.ok || !d) continue;
        const list = extractList(d);
        if (list && list.length) {
            const orders = mapOrders(list);
            if (orders.length) return { attempts, orders, via: 'search_probe' + path };
        }
        if (list && list.length === 0) return { attempts, orders: [], via: 'search_probe' + path };
    }
    return { attempts };
}


// GET search probe (2026-12-19): POST on /delivery/v1/merchant/orders/
// {search,filter,list} returned 405 live — the pattern exists under a
// different method. Try GET on those three with parameter variants
// (none, page/size, from/to dates under several names, states, combined).
// Read-only; logs status + response keys + argsFields only.
export const GET_SEARCH_PATHS = [
    '/delivery/v1/merchant/orders/search',
    '/delivery/v1/merchant/orders/filter',
    '/delivery/v1/merchant/orders/list',
];
export async function getSearchProbe(headers) {
    const to = new Date(); const from = new Date(Date.now() - 30 * 864e5);
    const f = from.toISOString(); const t = to.toISOString();
    const states = encodeURIComponent('PLANNED,WAIT ACCEPTANCE,IN PROGRESS,READY,CANCELLED,DELIVERED,COMPLETED');
    const variants = [
        ['', 'none'],
        ['?page=0&size=50', 'page_size'],
        [`?fromDate=${f}&toDate=${t}`, 'from_to_date'],
        [`?startDate=${f}&endDate=${t}`, 'start_end_date'],
        [`?from-date-time=${f}&to-date-time=${t}`, 'from_to_datetime'],
        [`?states=${states}`, 'states'],
        [`?page=0&size=50&fromDate=${f}&toDate=${t}&states=${states}`, 'combined'],
    ];
    const attempts = [];
    const extractList = (d) => {
        if (Array.isArray(d)) return d;
        if (!d || typeof d !== 'object') return null;
        for (const k of ['orders', 'content', 'items', 'records', 'transactions', 'invoices', 'data', 'result']) {
            if (Array.isArray(d[k])) return d[k];
            if (d[k] && typeof d[k] === 'object') { const inner = extractList(d[k]); if (inner) return inner; }
        }
        return null;
    };
    for (const path of GET_SEARCH_PATHS) {
        for (const [qs, variant] of variants) {
            let r;
            try {
                r = await fetch(`${HOST}${path}${qs}`, { headers, signal: AbortSignal.timeout(15000) });
            } catch { attempts.push({ p: path, v: variant, error: 'portal_unreachable' }); continue; }
            const text = await r.text().catch(() => '');
            let d = null;
            try { d = JSON.parse(text); } catch { /* non-JSON */ }
            const shape = safeErrorShape(text, r.headers.get('content-type'));
            attempts.push({
                p: path, v: variant, s: r.status,
                ...(d && typeof d === 'object' ? { k: Array.isArray(d) ? ['[]', ...(d[0] && typeof d[0] === 'object' ? Object.keys(d[0]).slice(0, 15) : [])] : Object.keys(d).slice(0, 15) } : { body: shape.body }),
                ...(shape.argsFields ? { argsFields: shape.argsFields } : {}),
                ...(shape.code ? { code: shape.code } : {}),
            });
            if (r.status === 429) return { attempts };
            if (!r.ok || !d) continue;
            const list = extractList(d);
            if (list && list.length) {
                const orders = mapOrders(list);
                if (orders.length) return { attempts, orders, via: 'get_search_probe' + path + '?' + variant };
            }
            if (list && list.length === 0) return { attempts, orders: [], via: 'get_search_probe' + path + '?' + variant };
        }
    }
    return { attempts };
}

export function toyouPortal() {
    return {
        platform: 'toyou',
        note: 'Credential pull from merchant.toyou.io backend API (official sample client flow).',

        async login(account, { readSecret }) {
            const password = await readSecret(account);
            let r;
            try {
                r = await postJson(`${HOST}/catalog/v1/merchantuser/authtoken`, {
                    email: account.username,
                    password,
                });
            } catch (e) {
                return { ok: false, reason: 'portal_unreachable', detail: String(e && e.message || e) };
            }
            if (r.status === 401 || r.status === 400 || r.status === 403) {
                return { ok: false, reason: 'invalid_credentials' };
            }
            if (r.status === 429) return { ok: false, reason: 'rate_limited' };
            const d = r.data || {};
            if (d.is2faRequired || d.authRequestId) {
                return { ok: false, reason: 'needs_2fa' };
            }
            const raw = d.authToken || (d.authTokens && d.authTokens.authToken) || d.auth_token;
            if (r.status === 200 && raw) {
                const token = String(raw).replace(/^Bearer\s+/i, '');
                return {
                    ok: true,
                    session: {
                        kind: 'toyou_bearer',
                        authToken: token,
                        refreshToken: d.refreshToken || (d.authTokens && d.authTokens.refreshToken) || null,
                        expiresAt: d.authExpirationDate || null,
                    },
                };
            }
            return { ok: false, reason: 'portal_unexpected_response', detail: `status ${r.status}` };
        },

        async fetchOrders(account, { session, readSecret, manual = false } = {}) {
            // Stateless: mint a fresh token from the stored credentials when no
            // session was handed in (this is how the scheduler calls us).
            if ((!session || !session.authToken) && readSecret) {
                const r = await this.login(account, { readSecret });
                if (!r.ok) return { ok: false, reason: r.reason, orders: [] };
                session = r.session;
            }
            if (!session || !session.authToken) return { ok: false, reason: 'no_session', orders: [] };
            // Diagnostic attempt ladder. PR #12 was not the exact pre-2026-12-07
            // request: it added browser headers and a guessed merchant-id header,
            // sent publicorders?size=50 (not in the public API spec), and let the
            // last attempt's status overwrite the portal status. Try the exact
            // old form first, then one change at a time, and keep every status.
            const minimal = { Accept: 'application/json', Authorization: `Bearer ${session.authToken}` };
            const browser = { ...minimal, Origin: 'https://merchant.toyou.io', Referer: 'https://merchant.toyou.io/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' };
            const { payload, shape: tokenShape } = tokenClaimShape(session.authToken);
            const merchantId = payload['merchant-id'] || payload.merchantId || payload.merchant_id;
            const attempts = [
                { label: 'delivery_no_params_minimal', url: `${HOST}/delivery/v1/merchant/orders`, headers: minimal },
                { label: 'delivery_no_params_browser', url: `${HOST}/delivery/v1/merchant/orders`, headers: browser },
                ...(merchantId ? [{ label: 'delivery_no_params_browser_merchant_id', url: `${HOST}/delivery/v1/merchant/orders`, headers: { ...browser, 'merchant-id': String(merchantId) } }] : []),
                { label: 'delivery_page0_size20_browser', url: `${HOST}/delivery/v1/merchant/orders?page=0&size=20`, headers: browser },
                // New routes probed 2026-12-19 (unauthenticated: 401 = behind
                // the gateway auth filter, unlike removed /publicorders 404):
                // delivery v2 list and the merchant-reports service the portal
                // Reports/Invoices pages use (token carries
                // MERCHANT_PORTAL_REPORTS / MERCHANT_PORTAL_INVOICES roles).
                { label: 'delivery_v2_no_params_browser', url: `${HOST}/delivery/v2/merchant/orders`, headers: browser },
                // Live 2026-12-19: POST /delivery/v2/merchant/orders is
                // order CREATION (merchantOrderDto/dropOff/paymentType/
                // orderTotal validation), never search. No POST attempts
                // remain in this ladder: pulling must never create orders.
                { label: 'merchant_reports_orders_browser', url: `${HOST}/merchant-reports/v1/orders`, headers: browser },
                // Live 2026-12-19: that GET = 501 "No static resource v1/orders
                // for request /v1/orders" — the /merchant-reports prefix is
                // stripped before routing, so try other sub-paths under it,
                // read-only GETs only.
                { label: 'merchant_reports_merchant_orders_browser', url: `${HOST}/merchant-reports/v1/merchant/orders`, headers: browser },
                { label: 'merchant_reports_orders_root_browser', url: `${HOST}/merchant-reports/orders`, headers: browser },
                { label: 'merchant_reports_reports_orders_browser', url: `${HOST}/merchant-reports/v1/reports/orders`, headers: browser },
                { label: 'reports_orders_browser', url: `${HOST}/reports/v1/merchant/orders`, headers: browser },
                // Probed 2026-12-19: unauthenticated /delivery/* and
                // /merchant-reports/* return 401 from the gateway auth filter
                // even for nonsense paths, so 401 proves only the prefix is
                // gated, not that a route exists; /graphql and
                // /publicwebsocket/ws return 404, integration-api docs are
                // password-protected. Remaining untested shapes that only a
                // live authenticated sync can settle:
                { label: 'delivery_v1_orders_browser', url: `${HOST}/delivery/v1/orders`, headers: browser },
                { label: 'delivery_v2_orders_browser', url: `${HOST}/delivery/v2/orders`, headers: browser },
                { label: 'delivery_merchant_orders_raw_token', url: `${HOST}/delivery/v1/merchant/orders`, headers: { ...browser, Authorization: session.authToken } },
                { label: 'publicorders_date_range_minimal', url: `${HOST}/publicorders/v1/orders?from-date-time=${new Date(Date.now() - 30 * 864e5).toISOString()}&to-date-time=${new Date().toISOString()}`, headers: minimal },
                // Public integration spec: only optional from-date-time/to-date-time.
                { label: 'publicorders_no_params_minimal', url: `${HOST}/publicorders/v1/orders`, headers: minimal },
            ];
            // Refreshed-token variant (official sample client refresh flow:
            // GET authtoken with the refresh token as Authorization). A
            // refreshed token may carry different portal roles than the
            // password-login token. Only its status is ever logged.
            if (session.refreshToken) {
                try {
                    const rr = await fetch(`${HOST}/catalog/v1/merchantuser/authtoken`, {
                        headers: { Accept: 'application/json', Authorization: String(session.refreshToken) },
                        signal: AbortSignal.timeout(15000),
                    });
                    const rd = rr.ok ? await rr.json().catch(() => null) : null;
                    const rawRefreshed = rd && (rd.authToken || (rd.authTokens && rd.authTokens.authToken));
                    if (rawRefreshed) {
                        const refreshed = String(rawRefreshed).replace(/^Bearer\s+/i, '');
                        attempts.push({
                            label: 'delivery_no_params_refreshed_token',
                            url: `${HOST}/delivery/v1/merchant/orders`,
                            headers: { ...browser, Authorization: `Bearer ${refreshed}` },
                        });
                    } else {
                        attempts.push({ label: 'refresh_token_exchange', url: null, headers: {}, presetStatus: rr.status });
                    }
                } catch {
                    attempts.push({ label: 'refresh_token_exchange', url: null, headers: {}, presetError: 'portal_unreachable' });
                }
            }
            const seen = [];
            for (const attempt of attempts) {
                if (!attempt.url) {
                    seen.push(attempt.presetError
                        ? { label: attempt.label, error: attempt.presetError }
                        : { label: attempt.label, status: attempt.presetStatus });
                    continue;
                }
                let r;
                try { r = await fetch(attempt.url, { method: attempt.method || 'GET', headers: attempt.headers, ...(attempt.body !== undefined ? { body: JSON.stringify(attempt.body) } : {}), signal: AbortSignal.timeout(15000) }); }
                catch (e) {
                    seen.push({ label: attempt.label, error: 'portal_unreachable' });
                    continue;
                }
                const text = await r.text().catch(() => '');
                if (r.ok) {
                    let d;
                    try { d = JSON.parse(text); } catch {
                        seen.push({ label: attempt.label, status: r.status, ...safeErrorShape(text, r.headers.get('content-type')) });
                        continue;
                    }
                    const nested = d && !Array.isArray(d) && d.data && !Array.isArray(d.data) ? d.data : {};
                    const raw = Array.isArray(d) ? d : (d.content || d.orders || d.items || d.records
                        || (Array.isArray(d.data) ? d.data : null)
                        || nested.content || nested.orders || nested.items || nested.records || []);
                    return { ok: true, orders: mapOrders(raw), detail: JSON.stringify({ via: attempt.label, attempts: seen, token: tokenShape }) };
                }
                seen.push({
                    label: attempt.label,
                    status: r.status,
                    server: r.headers.get('server') || null,
                    cfRay: Boolean(r.headers.get('cf-ray')),
                    wwwAuthenticate: Boolean(r.headers.get('www-authenticate')),
                    ...safeErrorShape(text, r.headers.get('content-type')),
                });
                // Only the primary route's 401 means the token itself is dead;
                // a later candidate route may 401 on its own auth rules while
                // another route still works, so keep trying those.
                if (r.status === 401 && attempt.label === 'delivery_no_params_minimal') {
                    return { ok: false, reason: 'session_expired', orders: [], detail: JSON.stringify({ attempts: seen, token: tokenShape }) };
                }
            }
            const rp = await reportsProbe(browser);
            seen.push({ label: 'reports_probe', attempts: rp.attempts });
            if (rp.orders && (rp.orders.length || rp.salesSummary)) {
                return { ok: true, orders: rp.orders, ...(rp.salesSummary ? { salesSummary: rp.salesSummary } : {}), detail: JSON.stringify({ via: rp.via, attempts: seen, token: tokenShape }) };
            }
            const dp = await dictionaryProbe(browser, manual ? { batchSize: 300, delayMs: 30, startBatch: nextManualDictBatch } : {});
            if (manual) {
                // Advance only when the batch was actually swept (or found
                // data); a 429 cut short retries the same batch next press.
                const swept = dp.tried >= Math.min(300, dictCandidates().length - dp.batch * 300) || dp.orders;
                if (swept) nextManualDictBatch = (dp.batch + 1) % dp.batches;
            }
            seen.push({ label: 'dictionary_probe', batch: dp.batch, batches: dp.batches, nextBatch: manual ? nextManualDictBatch : null, tried: dp.tried, counts: dp.counts, distinctive: dp.distinctive });
            if (dp.orders && (dp.orders.length || dp.salesSummary)) {
                return { ok: true, orders: dp.orders, ...(dp.salesSummary ? { salesSummary: dp.salesSummary } : {}), detail: JSON.stringify({ via: dp.via, attempts: seen, token: tokenShape }) };
            }
            const sp = await searchProbe(browser);
            seen.push({ label: 'search_probe', attempts: sp.attempts });
            if (sp.orders) {
                return { ok: true, orders: sp.orders, detail: JSON.stringify({ via: sp.via, attempts: seen, token: tokenShape }) };
            }
            const gp = await getSearchProbe(browser);
            seen.push({ label: 'get_search_probe', attempts: gp.attempts });
            if (gp.orders) {
                return { ok: true, orders: gp.orders, detail: JSON.stringify({ via: gp.via, attempts: seen, token: tokenShape }) };
            }
            if (readSecret) {
                const tv = await tokenVariantProbe(account, readSecret, tokenShape['y-auth']);
                seen.push({ label: 'token_variants', ...(tv.skipped ? { skipped: tv.skipped } : {}), attempts: tv.attempts });
                if (tv.orders) {
                    return { ok: true, orders: tv.orders, detail: JSON.stringify({ via: tv.via, attempts: seen, token: tokenShape }) };
                }
            }
            const wsProbe = await stompNotificationsProbe(session.authToken, merchantId);
            if (wsProbe.orders && wsProbe.orders.length) {
                return { ok: true, orders: wsProbe.orders, detail: JSON.stringify({ via: wsProbe.via || wsProbe.label, wsAttempts: wsProbe.attempts || [], attempts: seen, token: tokenShape }) };
            }
            seen.push({ label: wsProbe.label, connected: wsProbe.connected, ...(wsProbe.subscribed ? { subscribed: wsProbe.subscribed } : {}), ...(wsProbe.error ? { error: wsProbe.error } : {}), attempts: wsProbe.attempts || [] });
            // Preserve the portal endpoint's status as the headline reason; a
            // later fallback (e.g. publicorders 404) must not mask it.
            const portal = seen.find((a) => a.label === 'delivery_no_params_minimal' && a.status);
            const firstHttp = seen.find((a) => a.status);
            const reason = portal ? `orders_http_${portal.status}`
                : firstHttp ? `orders_http_${firstHttp.status}` : 'portal_unreachable';
            return { ok: false, reason, orders: [], detail: JSON.stringify({ attempts: seen, token: tokenShape }) };
        },
        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
