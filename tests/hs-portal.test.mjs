// HungerStation portal connector unit tests (mocked fetch, no real account).
// Covers the login result mapping and the explicit not-mapped orders state,
// so a linked-but-not-pulling account never looks like a silent success.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hungerstationPortal } from '../src/connectors/hs-portal.js';

const account = { username: 'merchant@example.com' };
const readSecret = async () => 'test-password';
const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
});

// Successful login: token is normalized (Bearer prefix stripped), request
// shape matches the observed portal call.
let seen;
globalThis.fetch = async (url, opts = {}) => {
    seen = { url: String(url), body: JSON.parse(opts.body) };
    return json({ access_token: 'Bearer abc123' });
};
let r = await hungerstationPortal().login(account, { readSecret });
assert.equal(r.ok, true);
assert.equal(r.session.authToken, 'abc123');
assert.equal(seen.url, 'https://partner-auth.eu.prd.portal.restaurant/auth/v5/login-two-step');
assert.deepEqual(seen.body, { username: 'merchant@example.com', password: 'test-password', type: 'password' });

// Wrong credentials and rate limiting map to their own reasons.
globalThis.fetch = async () => json({ message: 'Please check your email and password.' }, 401);
r = await hungerstationPortal().login(account, { readSecret });
assert.deepEqual(r, { ok: false, reason: 'invalid_credentials' });

globalThis.fetch = async () => json({}, 429);
r = await hungerstationPortal().login(account, { readSecret });
assert.deepEqual(r, { ok: false, reason: 'rate_limited' });

// 2xx without a token means a second verification step, never a guess.
globalThis.fetch = async () => json({ two_step: true });
r = await hungerstationPortal().login(account, { readSecret });
assert.deepEqual(r, { ok: false, reason: 'needs_2fa' });

// Network failure is reported, not thrown.
globalThis.fetch = async () => { throw new Error('socket hang up'); };
r = await hungerstationPortal().login(account, { readSecret });
assert.equal(r.ok, false);
assert.equal(r.reason, 'portal_unreachable');

// Orders endpoint is not mapped yet: explicit reason, empty list, no throw.
r = await hungerstationPortal().fetchOrders(account, { readSecret });
assert.deepEqual(r, { ok: false, reason: 'orders_endpoint_not_mapped', orders: [] });

// Every reason this connector can return must have an Arabic UI message,
// otherwise the client sees a raw English code on the app card.
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
for (const reason of ['invalid_credentials', 'rate_limited', 'needs_2fa',
    'portal_unreachable', 'portal_unexpected_response', 'orders_endpoint_not_mapped']) {
    assert.ok(html.includes(`${reason}:`), `missing Arabic message for ${reason}`);
}

console.log('hs-portal tests ok');
