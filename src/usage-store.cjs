'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const STORE_DIRECTORY = 'vertex-paygo';
const STORE_FILE = 'usage-ledger.jsonl';
const UNASSIGNED_CREDENTIAL_ID = '__unassigned__';

function matchesRange(record, fromMs, toMs) {
    if (fromMs === undefined && toMs === undefined) return true;
    const createdMs = Date.parse(record.createdAt);
    if (!Number.isFinite(createdMs)) return false;
    if (fromMs !== undefined && createdMs < fromMs) return false;
    if (toMs !== undefined && createdMs > toMs) return false;
    return true;
}

function paginateRecords(all, { cursor, limit }) {
    const pageSize = parseLimit(limit);
    const position = decodeCursor(cursor);
    if (pageSize === null || !position) return null;
    const snapshot = position.snapshot === undefined ? all.length : Math.min(position.snapshot, all.length);
    const records = all.slice(0, snapshot);
    const page = records.slice(position.offset, position.offset + pageSize);
    const nextOffset = position.offset + page.length;
    const truncated = nextOffset < records.length;
    return {
        records: clone(page),
        ...(truncated ? { nextCursor: encodeCursor(nextOffset, snapshot), truncated: true } : {}),
    };
}

function ledgerPathForUser(user) {
    const root = user?.directories?.root;
    if (typeof root !== 'string' || root.length === 0) return null;
    return path.join(path.resolve(root), STORE_DIRECTORY, STORE_FILE);
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function parseLimit(value) {
    if (value === undefined || value === null || value === '') return 200;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 500 ? parsed : null;
}

function decodeCursor(value) {
    if (value === undefined || value === null || value === '') return { offset: 0, snapshot: undefined };
    try {
        const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
        if (!Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || !Number.isSafeInteger(parsed.snapshot) || parsed.snapshot < 0) return null;
        return parsed;
    } catch { return null; }
}

function encodeCursor(offset, snapshot) {
    return Buffer.from(JSON.stringify({ offset, snapshot })).toString('base64url');
}

class UsageStore {
    constructor({ fsModule = fs, now = () => Date.now(), pendingTimeoutMs = 35 * 60_000 } = {}) {
        this.fs = fsModule;
        this.now = now;
        this.pendingTimeoutMs = pendingTimeoutMs;
        this.activeIds = new Set();
        this.recoveredFiles = new Set();
        this.indexes = new Map();
    }

    #append(file, record) {
        this.fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        this.fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    }

    #read(file) {
        const cached = this.indexes.get(file);
        if (cached) return [...cached.values()];
        let text;
        try { text = this.fs.readFileSync(file, 'utf8'); }
        catch (error) {
            if (error?.code === 'ENOENT') {
                this.indexes.set(file, new Map());
                return [];
            }
            throw error;
        }
        const records = new Map();
        for (const line of text.split('\n')) {
            if (!line) continue;
            try {
                const record = JSON.parse(line);
                if (record && typeof record.id === 'string') records.set(record.id, record);
            } catch { /* Ignore a partial final append after an interrupted write. */ }
        }
        this.indexes.set(file, records);
        return [...records.values()];
    }

    #recover(file, records) {
        const firstAccess = !this.recoveredFiles.has(file);
        this.recoveredFiles.add(file);
        const cutoff = this.now() - this.pendingTimeoutMs;
        for (const record of records) {
            if (record.status === 'pending' && (firstAccess && !this.activeIds.has(record.id)
                || this.activeIds.has(record.id) && Date.parse(record.createdAt) <= cutoff)) {
                const timedOut = this.activeIds.has(record.id);
                const recovered = { ...record, status: 'incomplete', errorCode: timedOut ? 'USAGE_CAPTURE_TIMEOUT' : 'PROCESS_RESTARTED' };
                this.#append(file, recovered);
                Object.assign(record, recovered);
                this.indexes.get(file)?.set(record.id, recovered);
                this.activeIds.delete(record.id);
            }
        }
        return records;
    }

    create(user, details) {
        const file = ledgerPathForUser(user);
        if (!file) return null;
        this.#recover(file, this.#read(file));
        const chatId = details.chatId ?? null;
        const record = {
            id: randomUUID(),
            chatId,
            createdAt: new Date(this.now()).toISOString(),
            model: details.model,
            source: details.source,
            tier: details.tier,
            region: details.region ?? null,
            stream: details.stream,
            ...(details.cacheControl === 'off' ? { cacheControl: 'off' } : {}),
            status: 'pending',
            usage: null,
            price: clone(details.price ?? null),
            credentialId: details.credentialId ?? null,
            credentialLabel: details.credentialLabel ?? null,
            requestOrigin: details.requestOrigin ?? (chatId ? 'chat' : 'background'),
        };
        this.#append(file, record);
        this.indexes.get(file)?.set(record.id, record);
        this.activeIds.add(record.id);
        return { file, id: record.id, record: clone(record) };
    }

    update(reference, patch) {
        if (!reference?.file || !reference?.id) return;
        const record = this.#recover(reference.file, this.#read(reference.file)).find(candidate => candidate.id === reference.id);
        if (!record || record.status !== 'pending' || !this.activeIds.has(record.id)) return;
        const updated = { ...record };
        if (patch.usage !== undefined) updated.usage = clone(patch.usage);
        if (patch.status) updated.status = patch.status;
        if (patch.errorCode) updated.errorCode = patch.errorCode;
        else if (patch.status === 'complete') delete updated.errorCode;
        this.#append(reference.file, updated);
        this.indexes.get(reference.file)?.set(updated.id, updated);
        if (updated.status !== 'pending') this.activeIds.delete(updated.id);
    }

    list(user, chatId, options = undefined) {
        const file = ledgerPathForUser(user);
        if (!file) return null;
        const all = typeof chatId === 'string' && chatId.length > 0
            ? this.#recover(file, this.#read(file)).filter(record => typeof record.chatId === 'string' && record.chatId === chatId)
            : [];
        if (options === undefined) return clone(all);
        return paginateRecords(all, options);
    }

    query(user, { scope = 'chat', chatId, credentialId, fromMs, toMs, cursor, limit } = {}) {
        const file = ledgerPathForUser(user);
        if (!file) return null;
        if (scope !== 'chat' && scope !== 'credential') return null;
        if (scope === 'chat' && (typeof chatId !== 'string' || chatId.length === 0)) return null;
        let all = this.#recover(file, this.#read(file));
        if (scope === 'chat') {
            all = all.filter(record => typeof record.chatId === 'string' && record.chatId === chatId);
        } else if (credentialId === UNASSIGNED_CREDENTIAL_ID) {
            all = all.filter(record => !record.credentialId);
        } else if (credentialId !== undefined) {
            all = all.filter(record => record.credentialId === credentialId);
        }
        if (fromMs !== undefined || toMs !== undefined) {
            all = all.filter(record => matchesRange(record, fromMs, toMs));
        }
        return paginateRecords(all, { cursor, limit });
    }

    catalog(user, { fromMs, toMs } = {}) {
        const file = ledgerPathForUser(user);
        if (!file) return null;
        let records = this.#recover(file, this.#read(file));
        if (fromMs !== undefined || toMs !== undefined) {
            records = records.filter(record => matchesRange(record, fromMs, toMs));
        }
        const conversations = new Map();
        const credentials = new Map();
        for (const record of records) {
            const createdAt = typeof record.createdAt === 'string' ? record.createdAt : '';
            const parsedMs = Date.parse(createdAt);
            const createdMs = Number.isFinite(parsedMs) ? parsedMs : -Infinity;

            if (typeof record.chatId === 'string' && record.chatId.length > 0) {
                const existing = conversations.get(record.chatId);
                if (!existing) {
                    conversations.set(record.chatId, {
                        chatId: record.chatId,
                        requestCount: 1,
                        lastCreatedAt: createdAt,
                        lastMs: createdMs,
                    });
                } else {
                    existing.requestCount += 1;
                    if (createdMs >= existing.lastMs) {
                        existing.lastMs = createdMs;
                        existing.lastCreatedAt = createdAt;
                    }
                }
            }

            const credId = record.credentialId || UNASSIGNED_CREDENTIAL_ID;
            const isUnassigned = credId === UNASSIGNED_CREDENTIAL_ID;
            const label = isUnassigned ? null : (record.credentialLabel ?? null);
            const source = record.source ?? null;
            const existingCred = credentials.get(credId);
            if (!existingCred) {
                credentials.set(credId, {
                    credentialId: credId,
                    credentialLabel: label,
                    source,
                    requestCount: 1,
                    lastCreatedAt: createdAt,
                    lastMs: createdMs,
                });
            } else {
                existingCred.requestCount += 1;
                if (createdMs >= existingCred.lastMs) {
                    existingCred.lastMs = createdMs;
                    existingCred.lastCreatedAt = createdAt;
                    if (!isUnassigned && label !== null) existingCred.credentialLabel = label;
                    if (source !== null) existingCred.source = source;
                } else if (!isUnassigned && existingCred.credentialLabel === null && label !== null) {
                    existingCred.credentialLabel = label;
                }
            }
        }
        const byNewest = (a, b, key) => (b.lastMs - a.lastMs)
            || b.lastCreatedAt.localeCompare(a.lastCreatedAt)
            || a[key].localeCompare(b[key]);
        return {
            conversations: [...conversations.values()]
                .sort((a, b) => byNewest(a, b, 'chatId'))
                .map(({ chatId, requestCount, lastCreatedAt }) => ({ chatId, requestCount, lastCreatedAt })),
            credentials: [...credentials.values()]
                .sort((a, b) => byNewest(a, b, 'credentialId'))
                .map(({ credentialId, credentialLabel, source, requestCount, lastCreatedAt }) => ({
                    credentialId,
                    credentialLabel,
                    source,
                    requestCount,
                    lastCreatedAt,
                })),
        };
    }

    getByIds(user, chatId, ids) {
        const file = ledgerPathForUser(user);
        if (!file) return null;
        this.#recover(file, this.#read(file));
        const index = this.indexes.get(file);
        const matched = [];
        if (typeof chatId === 'string' && chatId.length > 0) {
            for (const id of ids) {
                const record = index?.get(id);
                if (record && typeof record.chatId === 'string' && record.chatId === chatId) matched.push(record);
            }
        }
        return { records: clone(matched), truncated: false };
    }
}

module.exports = { STORE_DIRECTORY, STORE_FILE, UNASSIGNED_CREDENTIAL_ID, UsageStore, ledgerPathForUser };
