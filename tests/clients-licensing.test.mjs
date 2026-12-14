// Clients & licensing integration test: boots the real server on a temp DB.
// Run: npm test
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';

const PORT = 18099;
const base = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tahakkum-test-'));
const env = {
    ...process.env, PORT: String(PORT), DATA_DIR: dataDir,
    OWNER_EMAIL: 'owner@test.local', OWNER_PASSWORD: 'owner-test-password-123',
    MASTER_KEY: 'a'.repeat(64),
};
delete env.TURSO_URL; delete env.TURSO_TOKEN; delete env.OWNER_PASSWORD_RESET;

let server;
let log = '';
function startServer(extraEnv = {}) {
    server = spawn('node', ['src/server.js'], { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', (d) => { log += d; });
    server.stderr.on('data', (d) => { log += d; });
}
async function waitForServer() {
    for (let i = 0; i < 50; i++) {
        try { const h = await fetch(base + '/health'); if (h.ok) return; } catch {}
        await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('server did not start: ' + log.slice(-1000));
}
async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const exited = new Promise((r) => server.once('exit', r));
    server.kill('SIGTERM');
    await exited;
}
startServer();

async function req(method, p, { cookie, body } = {}) {
    const r = await fetch(base + p, {
        method,
        headers: { 'content-type': 'application/json', origin: base, ...(cookie ? { cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = {};
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
async function login(email, password) {
    const r = await req('POST', '/api/login', { body: { email, password } });
    return r;
}

try {
    await waitForServer();
    const owner = await login('owner@test.local', 'owner-test-password-123');
    assert.equal(owner.status, 200, 'owner login');
    const ownerBrands = await req('GET', '/api/brands', { cookie: owner.cookie });
    assert.equal(ownerBrands.json.brands.length, 0, 'owner page/API has no brands');
    const ownerCreateBrand = await req('POST', '/api/brands', { cookie: owner.cookie, body: { name_ar: 'براند مالك' } });
    assert.equal(ownerCreateBrand.status, 403, 'owner cannot create brands');
    assert.equal(ownerCreateBrand.json.error, 'owner_admin_only');

    // Legacy owner brands are preserved under the internal archive client.
    const initialList = await req('GET', '/api/admin/merchants', { cookie: owner.cookie });
    const archive = initialList.json.merchants.find((m) => m.internal_archive);
    assert.ok(archive, 'internal archive client exists');
    assert.equal(archive.brands.length, 0, 'archive brand names hidden from owner buyers list');
    assert.ok(archive.brand_count >= 2, 'legacy brands preserved in archive');
    assert.equal(archive.license.state, 'active');
    assert.equal(archive.license.expires_at, null, 'archive license never expires');
    const ownerArchiveDash = await req('GET', '/api/brands/legacy-brand-id/dashboard', { cookie: owner.cookie });
    assert.equal(ownerArchiveDash.status, 403, 'owner cannot open brand dashboards directly');
    const archiveSuspend = await req('PATCH', `/api/admin/merchants/${archive.id}/license`, { cookie: owner.cookie, body: { action: 'suspend' } });
    assert.equal(archiveSuspend.status, 403, 'archive cannot be suspended');
    const archiveDelete = await req('DELETE', `/api/admin/merchants/${archive.id}`, { cookie: owner.cookie });
    assert.equal(archiveDelete.status, 403, 'archive cannot be deleted');
    const archiveReset = await req('POST', `/api/admin/merchants/${archive.id}/reset-password`, { cookie: owner.cookie, body: {} });
    assert.equal(archiveReset.status, 200, 'owner can reset archive password to access saved data');
    const archiveLogin = await login(archive.email, archiveReset.json.generated_password);
    assert.equal(archiveLogin.status, 200, 'archive login');
    const archiveBrands = await req('GET', '/api/brands', { cookie: archiveLogin.cookie });
    assert.equal(archiveBrands.json.brands.length, archive.brand_count, 'archive sees preserved brands');
    const archiveDash = await req('GET', `/api/brands/${archiveBrands.json.brands[0].id}/dashboard`, { cookie: archiveLogin.cookie });
    assert.equal(archiveDash.status, 200, 'archive dashboard preserved');

    // Create two clients; second gets a generated password.
    const c1 = await req('POST', '/api/admin/merchants', { cookie: owner.cookie, body: {
        restaurant_name: 'مطعم العميل الأول', contact_name: 'أحمد', email: 'client1@test.local',
        password: 'client-one-pass', license_days: 365, max_brands: 1, notes: 'test',
    }});
    assert.equal(c1.status, 200, 'create client1: ' + JSON.stringify(c1.json));
    assert.equal(c1.json.license.state, 'active');
    const c2 = await req('POST', '/api/admin/merchants', { cookie: owner.cookie, body: {
        restaurant_name: 'Client Two', contact_name: 'Sara', email: 'client2@test.local', license_days: 30, max_brands: 2,
    }});
    assert.equal(c2.status, 200, 'create client2');
    assert.ok(c2.json.generated_password && c2.json.generated_password.length >= 8, 'generated password returned once');

    // Duplicate email rejected; non-owner cannot create clients.
    const dup = await req('POST', '/api/admin/merchants', { cookie: owner.cookie, body: { restaurant_name: 'X', email: 'client1@test.local' } });
    assert.equal(dup.status, 409, 'duplicate email');

    const l1 = await login('client1@test.local', 'client-one-pass');
    assert.equal(l1.status, 200, 'client1 login');
    const l2 = await login('client2@test.local', c2.json.generated_password);
    assert.equal(l2.status, 200, 'client2 login with generated password');

    // Isolation: each sees only own brand; cross-access forbidden.
    const b1 = await req('GET', '/api/brands', { cookie: l1.cookie });
    const b2 = await req('GET', '/api/brands', { cookie: l2.cookie });
    assert.equal(b1.json.brands.length, 1);
    assert.equal(b2.json.brands.length, 1);
    assert.notEqual(b1.json.brands[0].id, b2.json.brands[0].id);
    const cross = await req('GET', `/api/brands/${b2.json.brands[0].id}/dashboard`, { cookie: l1.cookie });
    assert.equal(cross.status, 403, 'cross-tenant dashboard forbidden');
    const crossInv = await req('GET', `/api/brands/${b1.json.brands[0].id}/invoices`, { cookie: l2.cookie });
    assert.equal(crossInv.status, 403, 'cross-tenant invoices forbidden');
    assert.ok(!archiveBrands.json.brands.some((b) => b.id === b1.json.brands[0].id), 'archive excludes buyer brands');

    // Brand limit enforced (client1 max 1).
    const over = await req('POST', '/api/brands', { cookie: l1.cookie, body: { name_ar: 'فرع إضافي' } });
    assert.equal(over.status, 403);
    assert.equal(over.json.error, 'brand_limit_reached');

    // Terms: required, then accepted.
    const me1 = await req('GET', '/api/me', { cookie: l1.cookie });
    assert.equal(me1.json.terms_required, true);
    assert.equal(me1.json.license.restaurant_name, 'مطعم العميل الأول');
    const terms = await req('POST', '/api/me/terms', { cookie: l1.cookie, body: {} });
    assert.equal(terms.status, 200);
    const me1b = await req('GET', '/api/me', { cookie: l1.cookie });
    assert.equal(me1b.json.terms_required, false);

    // Client password change works and revokes sessions.
    const pw = await req('POST', '/api/me/password', { cookie: l1.cookie, body: { currentPassword: 'client-one-pass', newPassword: 'client-one-new-pass' } });
    assert.equal(pw.status, 200, 'client password change: ' + JSON.stringify(pw.json));
    const oldSession = await req('GET', '/api/me', { cookie: l1.cookie });
    assert.equal(oldSession.status, 401, 'old session revoked');
    const l1b = await login('client1@test.local', 'client-one-new-pass');
    assert.equal(l1b.status, 200, 'login with new password');

    // Suspend blocks existing session and new login; reactivate restores.
    const id1 = c1.json.merchant.id;
    const susp = await req('PATCH', `/api/admin/merchants/${id1}/license`, { cookie: owner.cookie, body: { action: 'suspend' } });
    assert.equal(susp.json.license.state, 'suspended');
    const blockedSession = await req('GET', '/api/me', { cookie: l1b.cookie });
    assert.ok([401, 403].includes(blockedSession.status), 'suspended session blocked (revoked or license error)');
    const blockedLogin = await login('client1@test.local', 'client-one-new-pass');
    assert.equal(blockedLogin.status, 403);
    assert.ok(blockedLogin.json.message_ar && blockedLogin.json.message_en, 'bilingual block message');
    await req('PATCH', `/api/admin/merchants/${id1}/license`, { cookie: owner.cookie, body: { action: 'activate' } });
    const back = await login('client1@test.local', 'client-one-new-pass');
    assert.equal(back.status, 200, 'reactivated login');

    // Expiry blocks; renewal restores and extends.
    await req('PATCH', `/api/admin/merchants/${id1}/license`, { cookie: owner.cookie, body: { expires_at: new Date(Date.now() - 86400000).toISOString() } });
    const expired = await login('client1@test.local', 'client-one-new-pass');
    assert.equal(expired.status, 403);
    assert.equal(expired.json.error, 'license_expired');
    const renewed = await req('PATCH', `/api/admin/merchants/${id1}/license`, { cookie: owner.cookie, body: { action: 'renew', days: 365 } });
    assert.equal(renewed.json.license.state, 'active');
    assert.ok(new Date(renewed.json.license.expires_at) > new Date(Date.now() + 300 * 86400000), 'renewal extends ~1y');
    const back2 = await login('client1@test.local', 'client-one-new-pass');
    assert.equal(back2.status, 200, 'renewed login');

    // Owner buyer list shows both purchasers with license state/expiry,
    // separate from the internal archive; owner still has no brands.
    const list = await req('GET', '/api/admin/merchants', { cookie: owner.cookie });
    const buyers = list.json.merchants.filter((m) => !m.internal_archive);
    assert.equal(buyers.length, 2, 'two buying restaurants listed');
    assert.ok(buyers.every((m) => m.license && m.license.state && 'expires_at' in m.license && m.brands.length === 1));
    assert.ok(buyers.some((m) => m.license.restaurant_name === 'مطعم العميل الأول'), 'buyer restaurant name listed');
    assert.ok(list.json.merchants.some((m) => m.internal_archive && m.brands.length === 0 && m.brand_count >= 2), 'archive preserved separately without exposing brand names');
    const ownerBrandsAfter = await req('GET', '/api/brands', { cookie: owner.cookie });
    assert.equal(ownerBrandsAfter.json.brands.length, 0, 'owner still has no brands');

    // App credential linking: each client links own platform accounts,
    // passwords never returned, cross-tenant access forbidden, update
    // replaces, unlink deletes credentials, stub apps are honest.
    const brand1 = b1.json.brands[0].id, brand2 = b2.json.brands[0].id;
    const link1 = await req('POST', `/api/brands/${brand1}/platform-accounts`, { cookie: back2.cookie, body: { platform: 'keeta', username: 'rest1@keeta', password: 'keeta-secret-1' } });
    assert.equal(link1.status, 200, 'client1 links keeta');
    assert.equal(link1.json.account.connector_supported, false, 'keeta honestly not supported yet');
    assert.ok(!JSON.stringify(link1.json).includes('keeta-secret-1'), 'password not returned on link');
    const link2 = await req('POST', `/api/brands/${brand2}/platform-accounts`, { cookie: l2.cookie, body: { platform: 'keeta', username: 'rest2@keeta', password: 'keeta-secret-2' } });
    assert.equal(link2.status, 200, 'client2 links keeta');
    const accs1 = await req('GET', `/api/brands/${brand1}/platform-accounts`, { cookie: back2.cookie });
    assert.equal(accs1.json.accounts.length, 1);
    assert.ok(!JSON.stringify(accs1.json).includes('keeta-secret'), 'passwords never listed');
    assert.ok(!JSON.stringify(accs1.json).includes('rest2'), 'client1 cannot see client2 account');
    const crossAcc = await req('GET', `/api/brands/${brand2}/platform-accounts`, { cookie: back2.cookie });
    assert.equal(crossAcc.status, 403, 'cross-tenant accounts forbidden');
    const ownerAcc = await req('GET', `/api/brands/${brand1}/platform-accounts`, { cookie: owner.cookie });
    assert.equal(ownerAcc.status, 403, 'owner cannot see client credentials');
    const upd = await req('POST', `/api/brands/${brand1}/platform-accounts`, { cookie: back2.cookie, body: { platform: 'keeta', username: 'rest1-new@keeta', password: 'keeta-secret-3' } });
    assert.equal(upd.status, 200, 'update credentials');
    const accs1b = await req('GET', `/api/brands/${brand1}/platform-accounts`, { cookie: back2.cookie });
    assert.equal(accs1b.json.accounts.length, 1, 'update does not duplicate account');
    assert.ok(!JSON.stringify(accs1b.json).includes('keeta-secret-3'), 'updated password hidden');
    const unlink = await req('DELETE', `/api/brands/${brand1}/platform-accounts/${accs1b.json.accounts[0].id}`, { cookie: back2.cookie });
    assert.equal(unlink.status, 200, 'unlink works');
    const accs1c = await req('GET', `/api/brands/${brand1}/platform-accounts`, { cookie: back2.cookie });
    assert.equal(accs1c.json.accounts.length, 0, 'credentials deleted after unlink');
    const accs2 = await req('GET', `/api/brands/${brand2}/platform-accounts`, { cookie: l2.cookie });
    assert.equal(accs2.json.accounts.length, 1, 'client2 link untouched by client1 unlink');

    // Owner password reset via env: reboot on the same DB with
    // OWNER_PASSWORD_RESET; new password works, old one fails, and the
    // reset value never appears in the server log.
    await stopServer();
    const resetPassword = 'owner-reset-password-456';
    startServer({ OWNER_PASSWORD_RESET: resetPassword });
    await waitForServer();
    const ownerOld = await login('owner@test.local', 'owner-test-password-123');
    assert.equal(ownerOld.status, 401, 'old owner password rejected after reset');
    const ownerNew = await login('owner@test.local', resetPassword);
    assert.equal(ownerNew.status, 200, 'new owner password accepted after reset');
    assert.ok(!log.includes(resetPassword), 'reset password never logged');

    console.log('clients-licensing: all assertions passed');
} finally {
    await stopServer();
    fs.rmSync(dataDir, { recursive: true, force: true });
    if (process.exitCode) console.error(log.slice(-2000));
}
