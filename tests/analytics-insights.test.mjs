// Analytics insights test: top apps, profit by commission, best sellers.
// Run: node tests/analytics-insights.test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';

const PORT = 18101;
const base = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tahakkum-insights-'));
const env = { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, OWNER_EMAIL: 'owner@test.local', OWNER_PASSWORD: 'owner-test-password-123', MASTER_KEY: 'a'.repeat(64) };
delete env.TURSO_URL; delete env.TURSO_TOKEN; delete env.OWNER_PASSWORD_RESET;
const server = spawn('node', ['src/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });

async function req(method, p, { cookie, body, raw } = {}) {
    const r = await fetch(base + p, {
        method,
        headers: { origin: base, ...(cookie ? { cookie } : {}), ...(raw ? {} : { 'content-type': 'application/json' }) },
        body: raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await r.text();
    let json = {};
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}

try {
    for (let i = 0; i < 50; i++) {
        try { const h = await fetch(base + '/health'); if (h.ok) break; } catch {}
        await new Promise((r) => setTimeout(r, 200));
    }
    const owner = await req('POST', '/api/login', { body: { email: 'owner@test.local', password: 'owner-test-password-123' } });
    assert.equal(owner.status, 200, 'owner login: ' + log.slice(-500));
    await req('POST', '/api/admin/merchants', { cookie: owner.cookie, body: { restaurant_name: 'مطعم اختبار', email: 'client@test.local', password: 'client-test-pass-1', license_days: 365, max_brands: 1 } });
    const client = await req('POST', '/api/login', { body: { email: 'client@test.local', password: 'client-test-pass-1' } });
    assert.equal(client.status, 200, 'client login');
    owner.cookie = client.cookie;
    const brands = await req('GET', '/api/brands', { cookie: owner.cookie });
    const brandId = brands.json.brands[0].id;
    // Rates: toyou 20%, jahez 10% -> jahez higher margin.
    await req('PATCH', `/api/brands/${brandId}/commission`, { cookie: owner.cookie, body: { platform: 'toyou', rate: 20 } });
    await req('PATCH', `/api/brands/${brandId}/commission`, { cookie: owner.cookie, body: { platform: 'jahez', rate: 10 } });
    // Import orders: toyou 3x100, jahez 1x100 (today).
    const today = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);
    const csv = 'order_id,date,status,total\nT1,' + today + ',completed,100\nT2,' + today + ',completed,100\nT3,' + today + ',completed,100\n';
    const imp = await req('POST', `/api/brands/${brandId}/import-orders?platform=toyou&filename=t.csv`, { cookie: owner.cookie, raw: csv });
    assert.equal(imp.status, 200, 'import toyou: ' + JSON.stringify(imp.json));
    const csv2 = 'order_id,date,status,total\nJ1,' + today + ',completed,100\nJ2,' + today + ',cancelled,50\n';
    const imp2 = await req('POST', `/api/brands/${brandId}/import-orders?platform=jahez&filename=j.csv`, { cookie: owner.cookie, raw: csv2 });
    assert.equal(imp2.status, 200, 'import jahez: ' + JSON.stringify(imp2.json));

    const an = await req('GET', `/api/brands/${brandId}/analytics?days=7`, { cookie: owner.cookie });
    assert.equal(an.status, 200);
    const ins = an.json.insights;
    assert.ok(ins, 'insights present');
    assert.equal(ins.top_orders_app.platform, 'toyou', 'top orders = toyou');
    assert.equal(ins.top_profit_app.platform, 'toyou', 'top profit = toyou (240 > 90)');
    assert.equal(ins.top_profit_app.net, 240);
    assert.equal(ins.top_margin_app.platform, 'jahez', 'top margin = jahez 90%');
    assert.equal(ins.top_margin_app.margin_pct, 90);
    const jahez = ins.apps.find((a) => a.platform === 'jahez');
    assert.equal(jahez.commission_amount, 10);
    assert.equal(jahez.cancelled_gross, 50);
    assert.equal(ins.items_available, false, 'no invented items');
    assert.deepEqual(ins.best_sellers, []);
    console.log('analytics-insights: all assertions passed');
} finally {
    server.kill('SIGTERM');
}
