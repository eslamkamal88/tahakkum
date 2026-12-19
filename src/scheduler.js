// Sync scheduler: pulls every active platform account on a fixed cadence and
// records each run in sync_jobs. Connector failures mark the account and stop
// after 3 consecutive failures until a human looks (alert surface for the
// owner dashboard).
import { getConnector } from './connectors/index.js';
import { decryptSecret } from './vault.js';
import { generateWeeklyReport, previousWeekRange } from './report.js';

const ORDERS_INTERVAL_MS = 10 * 60 * 1000;   // orders every 10 minutes
const MAX_CONSECUTIVE_FAILURES = 3;

export function startScheduler(store, log = console.log) {
    async function syncAccount(acc, { manual = false } = {}) {
        const connector = await getConnector(acc.platform);
        const readSecret = async (a) => decryptSecret(a.vault_ref);
        const job = store.insert('sync_jobs', {
            brand_id: acc.brand_id, platform_account_id: acc.id,
            kind: 'orders', started_at: new Date().toISOString(), status: 'running',
        });
        let result;
        try { result = await connector.fetchOrders(acc, { readSecret, manual }); }
        catch (e) { result = { ok: false, reason: 'connector_exception' }; }
        const nowIso = new Date().toISOString();
        store.update('platform_accounts', acc.id, {
            last_sync_at: nowIso,
            last_error: result.ok ? null : (result.reason || 'unknown'),
            last_rows: result.ok ? result.orders.length : 0,
        });
        if (!result.ok && /_not_mapped$/.test(result.reason || '')) {
            // Endpoint not mapped yet for this connector: not an account failure.
            store.update('sync_jobs', job.id, { status: 'skipped', error: result.reason, finished_at: new Date().toISOString() });
            await store.flush();
            return result;
        }
        if (result.ok) {
            if (result.orders.length) {
                store.remove('orders', (o) => o.brand_id === acc.brand_id && o.platform === acc.platform && o.demo);
            }
            for (const o of result.orders) {
                const ex = store.find('orders', (x) => x.brand_id === acc.brand_id && x.platform === acc.platform && x.platform_order_id === o.platform_order_id);
                if (ex.length) {
                    if (o.customer_hash && !ex[0].customer_hash) store.update('orders', ex[0].id, { customer_hash: o.customer_hash });
                    continue;
                }
                store.insert('orders', { ...o, brand_id: acc.brand_id, platform: acc.platform });
            }
            store.update('platform_accounts', acc.id, { status: 'active', consecutive_failures: 0, last_success_at: new Date().toISOString() });
            store.update('sync_jobs', job.id, { status: 'done', rows_pulled: result.orders.length, finished_at: new Date().toISOString() });
            await store.flush();
        } else {
            const failures = (acc.consecutive_failures || 0) + 1;
            const reasonStatus = result.reason === 'invalid_credentials' ? 'invalid_credentials'
                : result.reason === 'needs_2fa' ? 'needs_2fa'
                : acc.platform === 'toyou' && result.reason === 'orders_http_403' ? 'needs_setup' : null;
            store.update('platform_accounts', acc.id, {
                consecutive_failures: failures,
                status: reasonStatus || (failures >= MAX_CONSECUTIVE_FAILURES ? 'broken' : acc.status),
            });
            store.update('sync_jobs', job.id, { status: 'failed', error: result.detail ? `${result.reason} ${result.detail}`.slice(0, 2000) : result.reason, finished_at: new Date().toISOString() });
            await store.flush();
            log(`[sync] ${acc.platform} for account ${acc.id} failed: ${result.reason}${result.detail ? ' ' + result.detail : ''}`);
        }
        return result;
    }

    function tenantLicenseBlocked(brandId) {
        const brand = store.one('brands', (b) => b.id === brandId);
        if (!brand) return true;
        const tenant = store.one('users', (u) => u.id === brand.tenant_id);
        if (!tenant || tenant.role !== 'merchant') return false;
        const lic = store.one('licenses', (l) => l.tenant_id === tenant.id);
        return !!lic && (lic.status === 'suspended' || (lic.expires_at && new Date(lic.expires_at) <= new Date()));
    }

    let ticking = false;
    async function tick() {
        if (ticking) return;
        ticking = true;
        try { await tickOnce(); } finally { ticking = false; }
    }
    async function tickOnce() {
        // Suspended/expired clients stop syncing until renewed.
        // ToYou 403 accounts are retried at most every 6 hours (not never):
        // a gateway-side refusal can lift, and a deploy with new routes must
        // get one live attempt without a human pressing sync. Manual pull
        // from the UI always runs immediately regardless.
        const accounts = store.find('platform_accounts', (a) => (a.status === 'active' || a.status === 'pending' || (a.platform === 'toyou' && a.status === 'needs_setup'))
            && !(a.platform === 'toyou' && a.last_error === 'orders_http_403'
                && a.last_sync_at && Date.now() - new Date(a.last_sync_at).getTime() < 6 * 3600 * 1000)
            && !tenantLicenseBlocked(a.brand_id));
        for (const acc of accounts) await syncAccount(acc);
        await weeklyReports();
    }

    // Weekly PDF: once the previous ISO week has a report missing for a brand
    // that had any orders that week, generate it. Idempotent: existing reports
    // are skipped, so this is safe to run on every tick.
    async function weeklyReports() {
        try {
            const range = previousWeekRange();
            for (const brand of store.data.brands) {
                if (tenantLicenseBlocked(brand.id)) continue;
                if (store.one('reports', (r) => r.brand_id === brand.id && r.week_start === range.start && r.week_end === range.end)) continue;
                const hasOrders = store.find('orders', (o) => {
                    if (o.brand_id !== brand.id) return false;
                    const d = new Date(new Date(o.placed_at).getTime() + 3 * 3600000).toISOString().slice(0, 10);
                    return d >= range.start && d <= range.end;
                }).length > 0;
                if (!hasOrders) continue;
                await generateWeeklyReport(store, brand, range);
                log(`[report] weekly report generated for brand ${brand.id} (${range.start}..${range.end})`);
            }
        } catch (e) {
            log(`[report] weekly report generation failed: ${e.message || e}`);
        }
    }

    const timer = setInterval(tick, ORDERS_INTERVAL_MS);
    timer.unref();
    // Free hosting sleeps and restarts: sync shortly after every boot too.
    const boot = setTimeout(() => tick().catch((e) => log(`[sync] boot tick failed: ${e.message || e}`)), 20000);
    boot.unref();
    return { tick, syncAccount, stop: () => clearInterval(timer) };
}
