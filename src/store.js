// Tahakkum store: libsql (SQLite) persistence.
// Local development uses a file DB (file:...). Hosted deployments use Turso
// (set TURSO_URL and TURSO_TOKEN), which is free, cardless and persistent.
// The class keeps a synchronous in-memory API so the rest of the app does not
// change; mutations are persisted in order on a write queue, and callers that
// need durability before responding await store.flush().
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';

const COLLECTIONS = ['users', 'brands', 'platform_accounts', 'orders', 'order_items', 'menu_items', 'offers', 'payouts', 'ratings', 'sessions', 'sync_jobs', 'audit_log', 'reports', 'pull_requests', 'licenses'];

export class Store {
    constructor(dir) {
        this.dir = dir;
        this.data = Object.fromEntries(COLLECTIONS.map((c) => [c, []]));
        fs.mkdirSync(dir, { recursive: true });
        const url = process.env.TURSO_URL || `file:${path.join(dir, 'tahakkum.db')}`;
        this.db = createClient({ url, authToken: process.env.TURSO_TOKEN });
        this.queue = Promise.resolve();
    }

    async init() {
        fs.mkdirSync(this.dir, { recursive: true });
        // Boot must never hang silently before the port opens (Render deploy
        // 2026-12-19 timed out with no startup log): bound each DB call and
        // retry, so a stuck Turso connection fails fast and visibly.
        const bounded = (label, fn) => Promise.race([
            fn(),
            new Promise((_, reject) => setTimeout(() => reject(new Error(`db_${label}_timeout`)), 20000).unref()),
        ]);
        let rs;
        for (let attempt = 1; ; attempt++) {
            try {
                await bounded('create', () => this.db.execute('CREATE TABLE IF NOT EXISTS entities (collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (collection, id))'));
                rs = await bounded('load', () => this.db.execute('SELECT collection, data FROM entities'));
                break;
            } catch (e) {
                console.error(`[store] init attempt ${attempt} failed: ${e.message || e}`);
                if (attempt >= 3) throw e;
                await new Promise((r) => setTimeout(r, 2000 * attempt));
            }
        }
        for (const row of rs.rows) {
            if (this.data[row.collection]) this.data[row.collection].push(JSON.parse(row.data));
        }
    }

    _enqueue(fn) {
        this.queue = this.queue.then(fn).catch((e) => console.error('[store] persist error:', e.message || e));
    }
    async flush() {
        // Bounded: a stuck write must not block boot or a request forever;
        // the queue keeps running in the background either way.
        await Promise.race([this.queue, new Promise((r) => setTimeout(r, 20000).unref())]);
    }
    // Writes are coalesced: many inserts in one tick become a few batched
    // round trips to Turso instead of one network call per row.
    _queueWrite(col, id, row) {
        if (!this.pending) this.pending = new Map();
        this.pending.set(col + '\u0000' + id, { col, id, row });
        if (this._scheduled) return;
        this._scheduled = true;
        this._enqueue(async () => {
            this._scheduled = false;
            const items = [...this.pending.values()];
            this.pending.clear();
            for (let i = 0; i < items.length; i += 100) {
                const stmts = items.slice(i, i + 100).map((it) => it.row
                    ? { sql: 'INSERT INTO entities (collection, id, data) VALUES (?, ?, ?) ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data', args: [it.col, it.id, JSON.stringify(it.row)] }
                    : { sql: 'DELETE FROM entities WHERE collection = ? AND id = ?', args: [it.col, it.id] });
                await this.db.batch(stmts, 'write');
            }
        });
    }
    _persist(col, id, row) { this._queueWrite(col, id, row); }
    _persistDelete(col, id) { this._queueWrite(col, id, null); }

    insert(col, row) {
        row.id = row.id || (col.slice(0, 3) + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
        row.created_at = row.created_at || new Date().toISOString();
        this.data[col].push(row);
        this._persist(col, row.id, row);
        return row;
    }
    update(col, id, patch) {
        const r = this.data[col].find((x) => x.id === id);
        if (r) { Object.assign(r, patch); this._persist(col, id, r); }
        return r;
    }
    find(col, pred) { return this.data[col].filter(pred); }
    one(col, pred) { return this.data[col].find(pred) || null; }
    remove(col, pred) {
        const removed = this.data[col].filter(pred);
        if (removed.length) {
            this.data[col] = this.data[col].filter((x) => !pred(x));
            for (const r of removed) this._persistDelete(col, r.id);
        }
    }
}
