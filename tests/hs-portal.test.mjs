import assert from 'node:assert';
import { hungerstationPortal, mapDelivery } from '../src/connectors/hs-portal.js';

const realFetch = globalThis.fetch;
function mock(handler) { globalThis.fetch = handler; }
const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// mapDelivery basics
const m = mapDelivery({ deliveryId: 'D1', status: 'DELIVERED', total: 120, createdAt: '2026-12-18T10:00:00Z' });
assert.equal(m.platform_order_id, 'D1');
assert.equal(m.status, 'completed');
assert.equal(m.gross, 120);

// login + fetchOrders success via deliveries
let urls = [];
mock(async (url, opts = {}) => {
    urls.push(String(url));
    if (String(url).includes('login-two-step')) return jsonRes(200, { access_token: 'tok123' });
    if (String(url).includes('/api/2/deliveries?')) {
        assert.equal(opts.headers.Authorization, 'Bearer tok123');
        return jsonRes(200, { deliveries: [
            { deliveryId: 'A1', status: 'delivered', total: 90, createdAt: '2026-12-18T09:00:00Z' },
            { deliveryId: 'A1', status: 'delivered', total: 90, createdAt: '2026-12-18T09:00:00Z' },
            { deliveryId: 'A2', status: 'cancelled', total: 50, createdAt: '2026-12-18T11:00:00Z' },
        ] });
    }
    return jsonRes(404, {});
});
let r = await hungerstationPortal().fetchOrders({ username: 'a@b.c' }, { readSecret: async () => 'pw' });
assert.equal(r.ok, true);
assert.equal(r.orders.length, 2, 'dedup by deliveryId');
assert.equal(r.orders[1].status, 'cancelled');

// 401 everywhere -> session_expired with key-only diagnostics
mock(async (url) => String(url).includes('login')
    ? jsonRes(200, { token: 't' })
    : jsonRes(401, { code: 'unauthorized-error', message: 'secret-value' }));
r = await hungerstationPortal().fetchOrders({ username: 'a@b.c' }, { readSecret: async () => 'pw' });
assert.equal(r.ok, false);
assert.equal(r.reason, 'session_expired');
assert.ok(!r.detail.includes('secret-value'), 'no values in detail');

// needs_2fa preserved
mock(async () => jsonRes(200, { nextStep: 'otp' }));
r = await hungerstationPortal().login({ username: 'a@b.c' }, { readSecret: async () => 'pw' });
assert.equal(r.reason, 'needs_2fa');

globalThis.fetch = realFetch;
console.log('hs-portal tests ok');
