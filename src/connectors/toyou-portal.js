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

        async fetchOrders(account, { session, readSecret } = {}) {
            // Stateless: mint a fresh token from the stored credentials when no
            // session was handed in (this is how the scheduler calls us).
            if ((!session || !session.authToken) && readSecret) {
                const r = await this.login(account, { readSecret });
                if (!r.ok) return { ok: false, reason: r.reason, orders: [] };
                session = r.session;
            }
            if (!session || !session.authToken) return { ok: false, reason: 'no_session', orders: [] };
            // Before 2026-12-07 this called /delivery/v1/merchant/orders
            // with no query params and pulling worked. Adding
            // ?page=0&size=100 started returning 403 for merchant-portal
            // accounts, so try the original form first, then variants.
            const hdr = { Accept: 'application/json', Authorization: `Bearer ${session.authToken}`, Origin: 'https://merchant.toyou.io', Referer: 'https://merchant.toyou.io/', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36' };
            try {
                const payload = JSON.parse(Buffer.from(String(session.authToken).split('.')[1], 'base64url').toString());
                if (payload['merchant-id']) hdr['merchant-id'] = payload['merchant-id'];
            } catch { /* token not a JWT */ }
            const urls = [
                `${HOST}/delivery/v1/merchant/orders`,
                `${HOST}/delivery/v1/merchant/orders?size=50`,
                `${HOST}/delivery/v1/merchant/orders?page=0&size=20`,
                `${HOST}/publicorders/v1/orders?size=50`,
            ];
            let lastErr = 'orders_http_403';
            for (const url of urls) {
                let r;
                try { r = await fetch(url, { headers: hdr }); }
                catch { lastErr = 'portal_unreachable'; continue; }
                if (r.status === 401) return { ok: false, reason: 'session_expired', orders: [] };
                if (!r.ok) { lastErr = `orders_http_${r.status}`; continue; }
                let d;
                try { d = await r.json(); } catch { lastErr = 'orders_bad_json'; continue; }
                const raw = Array.isArray(d) ? d : (d.content || d.orders || d.items || d.data || d.records || []);
                return { ok: true, orders: mapOrders(raw) };
            }
            return { ok: false, reason: lastErr, orders: [] };
        },

        async fetchMenu() { return { ok: false, reason: 'menu_endpoint_not_mapped', items: [] }; },
        async pushMenuUpdate() { return { ok: false, reason: 'menu_endpoint_not_mapped' }; },
        async fetchPayouts() { return { ok: false, reason: 'not_implemented', payouts: [] }; },
        async fetchRatings() { return { ok: false, reason: 'not_implemented' }; },
    };
}
