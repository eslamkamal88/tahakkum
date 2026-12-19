import assert from 'node:assert';
import { ninjaPortal, mapOrder as mapNinja } from '../src/connectors/ninja-portal.js';
import { keetaPortal, mapOrder as mapKeeta } from '../src/connectors/keeta-portal.js';
import { chefzPortal, mapOrder as mapChefz } from '../src/connectors/chefz-portal.js';
import { getConnector } from '../src/connectors/index.js';

const realFetch = globalThis.fetch;
function mockFetch(handler) { globalThis.fetch = handler; }
function jsonRes(status, obj) {
    return { status, ok: status >= 200 && status < 300, headers: { get: () => null, getSetCookie: () => [] },
        json: async () => obj, text: async () => JSON.stringify(obj) };
}

// Ninja: login + orders envelope, dedupe, status mapping
{
    const calls = [];
    mockFetch(async (url, opts = {}) => {
        calls.push({ url: String(url), opts });
        if (String(url).includes('/users/login')) return jsonRes(200, { jwtToken: 'tok123', refreshToken: 'r' });
        if (String(url).includes('/restaurants/orders')) return jsonRes(200, { meta: {}, data: [
            { id: 1, attributes: { externalId: 'N1', status: 'delivered', total: 120, createdAt: '2026-12-19T10:00:00Z', branchName: 'B1' } },
            { id: 2, attributes: { externalId: 'N1', status: 'delivered', total: 120 } },
            { id: 3, attributes: { externalId: 'N2', status: 'cancelled', total: 50 } },
        ] });
        return jsonRes(404, {});
    });
    const c = ninjaPortal();
    const r = await c.fetchOrders({ username: 'a@b.com' }, { readSecret: async () => 'pw' });
    assert.equal(r.ok, true);
    assert.equal(r.orders.length, 2);
    assert.equal(r.orders[0].status, 'completed');
    assert.equal(r.orders[0].gross, 120);
    assert.equal(r.orders[1].status, 'cancelled');
    assert.ok(calls[0].url.includes('admin.ananinja.com/users/login'));
    assert.ok(calls[1].opts.headers.Authorization === 'Bearer tok123');
    assert.ok(!JSON.stringify(r).includes('pw'));
    console.log('ninja ok');
}

// Keeta: guarded login honest; session fetch parses orders; passport code = session_expired
{
    const c = keetaPortal();
    const login = await c.login({ username: 'x' }, { readSecret: async () => 'pw' });
    assert.equal(login.ok, false);
    assert.equal(login.reason, 'needs_2fa');
    mockFetch(async () => jsonRes(200, { code: 0, data: { list: [
        { orderViewId: 'K1', statusDesc: 'delivered', totalPrice: 80, createTime: 1797660000000, shopName: 'S' },
    ] } }));
    const r = await c.fetchOrders({}, { session: { cookie: 'a=b' } });
    assert.equal(r.ok, true);
    assert.equal(r.orders[0].platform_order_id, 'K1');
    assert.equal(r.orders[0].status, 'completed');
    mockFetch(async () => jsonRes(200, { code: 50103, message: 'passport' }));
    const r2 = await c.fetchOrders({}, { session: { cookie: 'a=b' } });
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'session_expired');
    console.log('keeta ok');
}

// Chefz: recaptcha login honest; session fetch parses JSON orders
{
    const c = chefzPortal();
    mockFetch(async (url, opts = {}) => {
        if (!opts.method) return { status: 200, ok: true, headers: { get: () => null, getSetCookie: () => ['PHPSESSID=x; Path=/'] },
            text: async () => '<input name="_csrf-newportal" value="csrf1"><div class="g-recaptcha"></div>', json: async () => null };
        return { status: 200, ok: true, headers: { get: () => null, getSetCookie: () => [] },
            text: async () => '<div class="g-recaptcha"></div> sign-in/login', json: async () => null };
    });
    const login = await c.login({ username: 'u' }, { readSecret: async () => 'pw' });
    assert.equal(login.ok, false);
    assert.equal(login.reason, 'needs_2fa');
    mockFetch(async () => jsonRes(200, { orders: [
        { orderId: 'C1', status: 'completed', total: 200, createdAt: '2026-12-19T09:00:00Z' },
    ] }));
    const r = await c.fetchOrders({}, { session: { cookie: 'PHPSESSID=x' } });
    assert.equal(r.ok, true);
    assert.equal(r.orders[0].gross, 200);
    console.log('chefz ok');
}

// Registry wiring
for (const p of ['keeta', 'ninja', 'chefz']) {
    const c = await getConnector(p);
    assert.equal(c.platform, p);
    assert.equal(typeof c.fetchOrders, 'function');
}
assert.equal(mapNinja({ attributes: { externalId: 'x', status: 'new', total: 1 } }).status, 'new');
assert.equal(mapKeeta({ orderViewId: 'x', statusDesc: 'cancelled', totalPrice: 1 }).status, 'cancelled');
assert.equal(mapChefz({ orderId: 'x', status: 'pending', total: 1 }).status, 'new');

globalThis.fetch = realFetch;
console.log('apps-portals: all assertions passed');
