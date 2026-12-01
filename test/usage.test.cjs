/*
 * Copyright (c) 2026 Mana Nekoha
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OpenAIUsageCapture, UsageCapture } = require('../src/usage-capture.cjs');
const { UsageStore } = require('../src/usage-store.cjs');
const { createUsageHandler } = require('../src/usage-route.cjs');
const {
    validateCredentialId,
    validatePreparePayload,
    validateUsageIds,
    validateUsageRange,
    validateUsageScope,
} = require('../src/protocol.cjs');
const { buildPayGoHeaders } = require('../src/header-policy.cjs');
const { createLoopbackTransport } = require('../src/loopback-server.cjs');
const { TicketStore } = require('../src/ticket-store.cjs');
const { PassThrough } = require('node:stream');

test('usage capture handles split SSE and keeps the latest cumulative metadata', () => {
    const capture = new UsageCapture({ stream: true });
    const body = [
        'data: {"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":2}}\n\n',
        'data: {"text":"你好","usageMetadata":{"promptTokenCount":10,"cachedContentTokenCount":3,"candidatesTokenCount":7,"thoughtsTokenCount":4,"trafficType":"ON_DEMAND"}}\n\n',
    ].join('');
    const bytes = Buffer.from(body);
    for (const chunk of [bytes.subarray(0, 17), bytes.subarray(17, 83), bytes.subarray(83, 111), bytes.subarray(111)]) capture.write(chunk);
    assert.deepEqual(capture.finish(), {
        promptTokenCount: 10,
        cachedContentTokenCount: 3,
        candidatesTokenCount: 7,
        thoughtsTokenCount: 4,
        toolUsePromptTokenCount: 0,
        trafficType: 'ON_DEMAND',
    });
});

test('partial cumulative SSE frames merge fields without summing or clearing earlier counts', () => {
    const capture = new UsageCapture({ stream: true });
    capture.write(Buffer.from('data: {"usageMetadata":{"promptTokenCount":10,"cachedContentTokenCount":6,"thoughtsTokenCount":2}}\n\n'));
    capture.write(Buffer.from('data: {"usageMetadata":{"candidatesTokenCount":7}}\n\n'));
    assert.deepEqual(capture.finish(), {
        promptTokenCount: 10,
        cachedContentTokenCount: 6,
        thoughtsTokenCount: 2,
        candidatesTokenCount: 7,
        toolUsePromptTokenCount: 0,
    });
});

test('usage capture reads non-stream JSON without retaining generated content', () => {
    const capture = new UsageCapture({ stream: false });
    capture.write(Buffer.from('{"candidates":[{"content":{"parts":[{"text":"secret response"}]}}],'));
    capture.write(Buffer.from('"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":8}}'));
    assert.deepEqual(capture.finish(), {
        promptTokenCount: 5,
        candidatesTokenCount: 8,
        cachedContentTokenCount: 0,
        thoughtsTokenCount: 0,
        toolUsePromptTokenCount: 0,
    });
});

test('usage ledger persists, immediately recovers prior-process pending records, and isolates user roots', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-'));
    const userA = { directories: { root: path.join(root, 'a') } };
    const userB = { directories: { root: path.join(root, 'b') } };
    let now = Date.UTC(2026, 0, 1);
    try {
        const first = new UsageStore({ now: () => now, pendingTimeoutMs: 1000 });
        const reference = first.create(userA, {
            chatId: 'chat-1', model: 'gemini-2.5-pro', source: 'vertexai', tier: 'standard',
            region: 'us-central1', stream: true, price: { input: 1, cachedInput: 0.1, output: 2 },
        });
        assert.match(reference.id, /^[0-9a-f-]{36}$/u);
        assert.deepEqual(first.list(userB, 'chat-1'), []);
        const restarted = new UsageStore({ now: () => now, pendingTimeoutMs: 1000 });
        const [record] = restarted.list(userA, 'chat-1');
        assert.equal(record.status, 'incomplete');
        assert.equal(record.errorCode, 'PROCESS_RESTARTED');
        assert.equal(record.usage, null);
        assert.deepEqual(record.price, { input: 1, cachedInput: 0.1, output: 2 });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('usage route requires a real user root and returns only the requested chat', () => {
    const calls = [];
    const handler = createUsageHandler({ usageStore: { list(user, chatId, page) { calls.push({ user, chatId, page }); return { records: [{ id: 'usage' }] }; } } });
    const response = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    handler({ query: { chatId: 'chat:abc' }, user: { directories: { root: 'user-a' } } }, response);
    assert.deepEqual(response.body, { ok: true, records: [{ id: 'usage' }] });
    assert.equal(calls[0].chatId, 'chat:abc');

    const anonymous = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    handler({ query: { chatId: 'chat:abc' }, user: { directories: {} } }, anonymous);
    assert.equal(anonymous.statusCode, 401);
});

test('large JSON scans only top-level usage metadata and oversized SSE resumes at the next event', () => {
    const json = new UsageCapture({ stream: false, maxBufferBytes: 256 });
    json.write(Buffer.from(`{"candidates":[{"content":{"parts":[{"text":"${'x'.repeat(3 * 1024 * 1024)}"}]}}],`));
    json.write(Buffer.from('"usageMetadata":{"promptTokenCount":21,"candidatesTokenCount":34}}'));
    assert.equal(json.finish().candidatesTokenCount, 34);
    assert.equal(json.limitExceeded, false);

    const sse = new UsageCapture({ stream: true, maxBufferBytes: 256 });
    sse.write(Buffer.from(`data: {"text":"${'x'.repeat(1024)}"}\n\n`));
    sse.write(Buffer.from('data: {"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":9}}\n\n'));
    assert.equal(sse.finish().candidatesTokenCount, 9);
    assert.equal(sse.limitExceeded, false);

    const truncatedFinal = new UsageCapture({ stream: true, maxBufferBytes: 256 });
    truncatedFinal.write(Buffer.from('data: {"usageMetadata":{"promptTokenCount":8}}\n\n'));
    truncatedFinal.write(Buffer.from(`data: {"usageMetadata":{"candidatesTokenCount":9},"padding":"${'x'.repeat(1024)}"}\n\n`));
    assert.equal(truncatedFinal.finish().promptTokenCount, 8);
    assert.equal(truncatedFinal.limitExceeded, true);
});

test('usage ledger pagination has a stable snapshot and never deletes history', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-pages-'));
    const user = { directories: { root } };
    const store = new UsageStore();
    const details = { chatId: 'chat-pages', model: 'gemini', source: 'vertexai', tier: 'standard', region: 'global', stream: false, price: null };
    try {
        for (let index = 0; index < 3; index += 1) store.create(user, details);
        const first = store.list(user, 'chat-pages', { limit: 2 });
        assert.equal(first.records.length, 2);
        assert.equal(first.truncated, true);
        assert.equal(typeof first.nextCursor, 'string');
        store.create(user, details);
        const second = store.list(user, 'chat-pages', { limit: 2, cursor: first.nextCursor });
        assert.equal(second.records.length, 1);
        assert.equal(second.nextCursor, undefined);
        assert.equal(store.list(user, 'chat-pages').length, 4);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('usage ledger caches its folded JSONL index and times out live pending records', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-index-'));
    const user = { directories: { root } };
    let reads = 0;
    let now = Date.UTC(2026, 0, 1);
    const countedFs = Object.create(fs);
    countedFs.readFileSync = (...args) => { reads += 1; return fs.readFileSync(...args); };
    const store = new UsageStore({ fsModule: countedFs, now: () => now, pendingTimeoutMs: 1000 });
    try {
        store.create(user, { chatId: 'chat-index', model: 'gemini', source: 'vertexai', tier: 'standard', region: 'global', stream: false, price: null });
        store.list(user, 'chat-index');
        assert.equal(reads, 1);
        now += 1001;
        const [record] = store.list(user, 'chat-index');
        assert.equal(record.status, 'incomplete');
        assert.equal(record.errorCode, 'USAGE_CAPTURE_TIMEOUT');
        assert.equal(reads, 1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Standard is proxied for both Google sources without tier headers or body policy', () => {
    for (const source of ['vertexai', 'makersuite']) {
        const config = validatePreparePayload({
            protocolVersion: 3, chat_completion_source: source, model: 'gemini-2.5-flash', stream: false,
            tier: 'standard', paygoOnly: false,
            ...(source === 'vertexai' ? { vertexai_auth_mode: 'full', vertexai_region: 'us-central1' } : {}),
        });
        assert.equal(config.tier, 'standard');
        assert.deepEqual(buildPayGoHeaders(config), {});
    }
});

test('usage price and chat identifiers are validated and snapshotted', () => {
    const config = validatePreparePayload({
        protocolVersion: 3, chat_completion_source: 'vertexai', model: 'gemini-2.5-pro', stream: true,
        tier: 'standard', paygoOnly: false, vertexai_auth_mode: 'full', vertexai_region: 'global',
        usageChatId: '123e4567-e89b-12d3-a456-426614174000',
        usagePrice: { input: 1.25, cachedInput: 0.2, output: 10, longContextThreshold: 200000, longInput: 2.5, longCachedInput: 0.4, longOutput: 15 },
    });
    assert.equal(config.usagePrice.longOutput, 15);
    const thresholdOnly = validatePreparePayload({
        protocolVersion: 3, chat_completion_source: 'vertexai', model: 'gemini-2.5-pro', stream: false,
        tier: 'standard', paygoOnly: false, vertexai_auth_mode: 'full', vertexai_region: 'global',
        usagePrice: { input: 1, cachedInput: 0.1, output: 3, longContextThreshold: 200000 },
    });
    assert.equal(thresholdOnly.usagePrice.longContextThreshold, 200000);
    assert.equal(thresholdOnly.usagePrice.longInput, undefined);
    assert.throws(() => validatePreparePayload({ ...config, chat_completion_source: config.source, vertexai_region: config.region, vertexai_auth_mode: config.authMode, usagePrice: { input: -1, cachedInput: 0, output: 1 } }), { code: 'INVALID_PREPARE_REQUEST' });
});

for (const stream of [true, false]) {
    test(`Standard proxy records ${stream ? 'split SSE' : 'JSON'} usage end to end`, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-e2e-'));
        const user = { directories: { root } };
        const usageStore = new UsageStore();
        const ticketStore = new TicketStore();
        const calls = [];
        const transport = createLoopbackTransport({
            usageStore, ticketStore,
            upstreamRequest(_target, options, callback) {
                calls.push(options);
                const request = new PassThrough();
                request.on('data', () => {});
                request.on('finish', () => {
                    const response = new PassThrough();
                    response.statusCode = 200;
                    response.headers = { 'content-type': stream ? 'text/event-stream' : 'application/json' };
                    callback(response);
                    const payload = stream
                        ? 'data: {"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":13}}\n\n'
                        : '{"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":13}}';
                    response.write(payload.slice(0, 19));
                    response.end(payload.slice(19));
                });
                return request;
            },
        });
        await transport.start();
        try {
            const usage = usageStore.create(user, {
                chatId: 'chat-e2e', model: 'gemini-2.5-flash', source: 'vertexai', tier: 'standard',
                region: 'us-central1', stream, price: null,
            });
            const issued = ticketStore.create({
                targetUrl: `https://us-central1-aiplatform.googleapis.com/v1/projects/demo/locations/us-central1/publishers/google/models/gemini-2.5-flash:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer private' },
                source: 'vertexai', model: 'gemini-2.5-flash', stream,
                endpoint: stream ? 'streamGenerateContent' : 'generateContent', tier: 'standard', region: 'us-central1',
                usageReference: { file: usage.file, id: usage.id },
            });
            const url = `${transport.baseUrl}/proxy/${issued.ticket}/v1/publishers/google/models/gemini-2.5-flash:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
            const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.proxySecret}` }, body: '{}' });
            assert.equal(response.status, 200);
            await response.text();
            const [record] = usageStore.list(user, 'chat-e2e');
            assert.equal(record.status, 'complete');
            assert.equal(record.usage.promptTokenCount, 11);
            assert.equal(record.usage.candidatesTokenCount, 13);
            assert.equal(record.price, null);
            assert.equal(Object.keys(calls[0].headers).some(name => /LLM|Server-Timeout/iu.test(name)), false);
        } finally {
            ticketStore.close();
            await transport.close();
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
}

test('validateUsageIds parses, deduplicates, and enforces format and batch limits', () => {
    assert.deepEqual(validateUsageIds('id-1,id-2,id-1,id:3.a_b'), ['id-1', 'id-2', 'id:3.a_b']);
    assert.deepEqual(validateUsageIds(['id-a,id-b', 'id-c', 'id-a']), ['id-a', 'id-b', 'id-c']);
    assert.equal(validateUsageIds(Array.from({ length: 50 }, (_, index) => `id-${index}`).join(',')).length, 50);

    for (const invalid of [
        undefined,
        null,
        '',
        [],
        'id-1,,id-2',
        'id-1, id-2',
        'id/1',
        'a'.repeat(129),
        [123],
        Array.from({ length: 51 }, (_, index) => `id-${index}`).join(','),
        Array.from({ length: 51 }, () => 'same-id').join(','),
    ]) {
        assert.throws(() => validateUsageIds(invalid), error => error.status === 400 && error.code === 'INVALID_USAGE_IDS');
    }
});

test('usage store getByIds isolates chats/users and recovers stale pending records', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-by-ids-'));
    const userA = { directories: { root: path.join(root, 'a') } };
    const userB = { directories: { root: path.join(root, 'b') } };
    let now = Date.UTC(2026, 0, 1);
    try {
        const store = new UsageStore({ now: () => now, pendingTimeoutMs: 1000 });
        const first = store.create(userA, {
            chatId: 'chat-a', model: 'gemini-2.5-pro', source: 'vertexai', tier: 'standard',
            region: 'global', stream: false, price: null,
        });
        const second = store.create(userA, {
            chatId: 'chat-a', model: 'gemini-2.5-pro', source: 'vertexai', tier: 'standard',
            region: 'global', stream: true, price: null,
        });
        const otherChat = store.create(userA, {
            chatId: 'chat-other', model: 'gemini-2.5-pro', source: 'vertexai', tier: 'standard',
            region: 'global', stream: false, price: null,
        });
        store.update(first, { status: 'complete', usage: { promptTokenCount: 3, candidatesTokenCount: 5 } });

        now += 1001;
        const result = store.getByIds(userA, 'chat-a', [second.id, otherChat.id, 'missing-id', first.id]);
        assert.equal(result.truncated, false);
        assert.deepEqual(result.records.map(record => record.id), [second.id, first.id]);
        assert.equal(result.records[0].status, 'incomplete');
        assert.equal(result.records[0].errorCode, 'USAGE_CAPTURE_TIMEOUT');
        assert.equal(result.records[1].status, 'complete');
        assert.deepEqual(store.getByIds(userB, 'chat-a', [first.id, second.id]), { records: [], truncated: false });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('usage route handles ?ids batch lookups and rejects invalid or mixed pagination params', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-route-ids-'));
    const user = { directories: { root } };
    const store = new UsageStore();
    const makeRes = () => ({ statusCode: 200, headers: {}, set(name, value) { this.headers[name] = value; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
    try {
        const a = store.create(user, { chatId: 'chat-1', model: 'gemini-2.5-pro', source: 'makersuite', tier: 'standard', region: null, stream: false, price: null });
        const b = store.create(user, { chatId: 'chat-2', model: 'gemini-2.5-pro', source: 'makersuite', tier: 'standard', region: null, stream: false, price: null });
        const handler = createUsageHandler({ usageStore: store });

        const ok = makeRes();
        handler({ query: { chatId: 'chat-1', ids: `${a.id},${b.id},${a.id}` }, user }, ok);
        assert.equal(ok.statusCode, 200);
        assert.equal(ok.body.ok, true);
        assert.equal(ok.body.truncated, false);
        assert.deepEqual(ok.body.records.map(record => record.id), [a.id]);

        const mixedLimit = makeRes();
        handler({ query: { chatId: 'chat-1', ids: a.id, limit: '10' }, user }, mixedLimit);
        assert.equal(mixedLimit.statusCode, 400);
        assert.equal(mixedLimit.body.code, 'INVALID_USAGE_PAGE');

        const mixedCursor = makeRes();
        handler({ query: { chatId: 'chat-1', ids: a.id, cursor: 'abc' }, user }, mixedCursor);
        assert.equal(mixedCursor.statusCode, 400);
        assert.equal(mixedCursor.body.code, 'INVALID_USAGE_PAGE');

        const badIds = makeRes();
        handler({ query: { chatId: 'chat-1', ids: '' }, user }, badIds);
        assert.equal(badIds.statusCode, 400);
        assert.equal(badIds.body.code, 'INVALID_USAGE_IDS');

        const tooMany = makeRes();
        handler({ query: { chatId: 'chat-1', ids: Array.from({ length: 51 }, (_, i) => `u-${i}`).join(',') }, user }, tooMany);
        assert.equal(tooMany.statusCode, 400);
        assert.equal(tooMany.body.code, 'INVALID_USAGE_IDS');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('OpenAIUsageCapture normalizes JSON and SSE usage without double-counting reasoning tokens or retaining content', () => {
    const jsonCapture = new OpenAIUsageCapture({ stream: false, maxBufferBytes: 256 });
    jsonCapture.write(Buffer.from(`{"id":"cmpl-1","choices":[{"message":{"role":"assistant","content":"${'a'.repeat(1024 * 1024)}"}}],`));
    jsonCapture.write(Buffer.from('"usage":{"prompt_tokens":120,"completion_tokens":50,"total_tokens":170,"prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":15}}}'));
    assert.deepEqual(jsonCapture.finish(), {
        promptTokenCount: 120,
        cachedContentTokenCount: 30,
        candidatesTokenCount: 35,
        thoughtsTokenCount: 15,
        totalTokenCount: 170,
    });
    assert.equal(jsonCapture.limitExceeded, false);

    // Optional fields omitted when absent, and reasoning_tokens clamped defensively.
    const minimal = new OpenAIUsageCapture({ stream: false });
    minimal.write(Buffer.from('{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4,"completion_tokens_details":{"reasoning_tokens":9}}}'));
    assert.deepEqual(minimal.finish(), {
        promptTokenCount: 10,
        candidatesTokenCount: 0,
        thoughtsTokenCount: 9,
    });

    const plain = new OpenAIUsageCapture({ stream: false });
    plain.write(Buffer.from('{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":4}}'));
    assert.deepEqual(plain.finish(), {
        promptTokenCount: 10,
        candidatesTokenCount: 4,
    });

    // Streaming SSE with split chunks, null usage frames, oversized content frame, and [DONE].
    const sse = new OpenAIUsageCapture({ stream: true, maxBufferBytes: 256 });
    const streamBody = [
        'data: {"id":"1","choices":[{"delta":{"content":"hi"}}],"usage":null}\n\n',
        `data: {"id":"2","choices":[{"delta":{"content":"${'z'.repeat(1024)}"}}]}\n\n`,
        'data: {"id":"3","choices":[],"usage":{"prompt_tokens":40,"completion_tokens":20,"total_tokens":60,"completion_tokens_details":{"reasoning_tokens":5}}}\n\n',
        'data: [DONE]\n\n',
    ].join('');
    const raw = Buffer.from(streamBody);
    sse.write(raw.subarray(0, 35));
    sse.write(raw.subarray(35, 1200));
    sse.write(raw.subarray(1200));
    assert.deepEqual(sse.finish(), {
        promptTokenCount: 40,
        candidatesTokenCount: 15,
        thoughtsTokenCount: 5,
        totalTokenCount: 60,
    });
    assert.equal(sse.limitExceeded, false);
});

test('usage query validators validate scope, from/to range, and credentialId', () => {
    assert.equal(validateUsageScope(undefined), 'chat');
    assert.equal(validateUsageScope(''), 'chat');
    for (const scope of ['chat', 'credential', 'catalog']) {
        assert.equal(validateUsageScope(scope), scope);
    }
    for (const bad of ['all', 'user', ['chat'], 123]) {
        assert.throws(() => validateUsageScope(bad), { status: 400, code: 'INVALID_USAGE_QUERY' });
    }

    assert.deepEqual(validateUsageRange(undefined, undefined), { fromMs: undefined, toMs: undefined });
    const isoRange = validateUsageRange('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00Z');
    assert.equal(isoRange.fromMs, Date.UTC(2026, 0, 1));
    assert.equal(isoRange.toMs, Date.UTC(2026, 0, 2));
    const epochRange = validateUsageRange(String(Date.UTC(2026, 0, 1)), String(Date.UTC(2026, 0, 1)));
    assert.equal(epochRange.fromMs, Date.UTC(2026, 0, 1));
    assert.equal(epochRange.toMs, Date.UTC(2026, 0, 1));

    for (const [from, to] of [
        ['not-a-date', undefined],
        [undefined, '2026-02-30T00:00:00Z'],
        ['-100', undefined],
        ['2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z'],
        ['200', '100'],
        [['100'], undefined],
    ]) {
        assert.throws(() => validateUsageRange(from, to), { status: 400, code: 'INVALID_USAGE_RANGE' });
    }

    assert.equal(validateCredentialId(undefined), undefined);
    assert.equal(validateCredentialId(''), undefined);
    assert.equal(validateCredentialId('__unassigned__'), '__unassigned__');
    assert.equal(validateCredentialId('proxy:https://proxy.example.com/v1'), 'proxy:https://proxy.example.com/v1');
    for (const bad of ['bad\nid', 'bad\x00id', 'x'.repeat(257), ' leading', ['id']]) {
        assert.throws(() => validateCredentialId(bad), { status: 400, code: 'INVALID_USAGE_QUERY' });
    }
});

test('usage store supports chatId:null, credential queries, __unassigned__, time ranges, and catalog', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-cred-'));
    const user = { directories: { root } };
    let now = Date.UTC(2026, 2, 1, 10, 0, 0);
    const store = new UsageStore({ now: () => now });
    try {
        const legacyUnassigned = store.create(user, {
            chatId: 'chat-old', model: 'gemini-2.5-flash', source: 'makersuite', tier: 'standard',
            region: null, stream: false, price: null,
        });
        assert.equal(legacyUnassigned.record.credentialId, null);
        assert.equal(legacyUnassigned.record.credentialLabel, null);
        assert.equal(legacyUnassigned.record.requestOrigin, 'chat');

        now += 60_000;
        const chatRec = store.create(user, {
            chatId: 'chat-new', model: 'gemini-2.5-pro', source: 'vertexai', tier: 'standard',
            region: 'global', stream: true, price: null,
            credentialId: 'secret:vertexai_service_account_json:sa-1',
            credentialLabel: 'Prod SA',
            requestOrigin: 'chat',
        });

        now += 60_000;
        const bgRec = store.create(user, {
            chatId: null, model: 'gemini-2.5-flash', source: 'vertexai', tier: 'standard',
            region: 'global', stream: false, price: null,
            credentialId: 'secret:vertexai_service_account_json:sa-1',
            credentialLabel: 'Prod SA',
        });
        assert.equal(bgRec.record.chatId, null);
        assert.equal(bgRec.record.requestOrigin, 'background');

        now += 60_000;
        const bridgeRec = store.create(user, {
            chatId: null, model: 'gemini-2.5-flash', source: 'makersuite', tier: 'standard',
            region: null, stream: true, price: null,
            credentialId: 'secret:api_key_makersuite:ms-1',
            credentialLabel: 'Bridge Studio Key',
            requestOrigin: 'bridge',
        });

        // list and getByIds strictly match non-null chatId and never return chatId: null records.
        assert.deepEqual(store.list(user, null), []);
        assert.deepEqual(store.getByIds(user, null, [bgRec.id, bridgeRec.id]), { records: [], truncated: false });
        assert.deepEqual(store.list(user, 'chat-new').map(r => r.id), [chatRec.id]);
        assert.deepEqual(store.getByIds(user, 'chat-new', [chatRec.id, bgRec.id]).records.map(r => r.id), [chatRec.id]);

        // Credential scope: omitted returns all records across chat/background/bridge.
        const allCred = store.query(user, { scope: 'credential' });
        assert.deepEqual(allCred.records.map(r => r.id), [legacyUnassigned.id, chatRec.id, bgRec.id, bridgeRec.id]);

        // Credential scope: specific credentialId.
        const saOnly = store.query(user, { scope: 'credential', credentialId: 'secret:vertexai_service_account_json:sa-1' });
        assert.deepEqual(saOnly.records.map(r => r.id), [chatRec.id, bgRec.id]);

        // Credential scope: __unassigned__.
        const unassigned = store.query(user, { scope: 'credential', credentialId: '__unassigned__' });
        assert.deepEqual(unassigned.records.map(r => r.id), [legacyUnassigned.id]);

        // Time range filtering on credential & chat scopes.
        const midStart = Date.UTC(2026, 2, 1, 10, 1, 0);
        const midEnd = Date.UTC(2026, 2, 1, 10, 2, 0);
        const ranged = store.query(user, { scope: 'credential', fromMs: midStart, toMs: midEnd });
        assert.deepEqual(ranged.records.map(r => r.id), [chatRec.id, bgRec.id]);

        // Catalog: conversations excludes chatId:null, credentials buckets null as __unassigned__, both sorted by lastCreatedAt desc.
        const fullCatalog = store.catalog(user);
        assert.deepEqual(fullCatalog.conversations.map(c => ({ chatId: c.chatId, requestCount: c.requestCount })), [
            { chatId: 'chat-new', requestCount: 1 },
            { chatId: 'chat-old', requestCount: 1 },
        ]);
        assert.deepEqual(fullCatalog.credentials.map(c => ({
            credentialId: c.credentialId,
            credentialLabel: c.credentialLabel,
            source: c.source,
            requestCount: c.requestCount,
        })), [
            { credentialId: 'secret:api_key_makersuite:ms-1', credentialLabel: 'Bridge Studio Key', source: 'makersuite', requestCount: 1 },
            { credentialId: 'secret:vertexai_service_account_json:sa-1', credentialLabel: 'Prod SA', source: 'vertexai', requestCount: 2 },
            { credentialId: '__unassigned__', credentialLabel: null, source: 'makersuite', requestCount: 1 },
        ]);

        const rangedCatalog = store.catalog(user, { fromMs: midStart, toMs: midEnd });
        assert.deepEqual(rangedCatalog.conversations.map(c => c.chatId), ['chat-new']);
        assert.deepEqual(rangedCatalog.credentials.map(c => c.credentialId), ['secret:vertexai_service_account_json:sa-1']);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('usage route wires scope=chat|credential|catalog, from/to ranges, and ids rejection rules', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vertex-usage-route-scopes-'));
    const user = { directories: { root } };
    let now = Date.UTC(2026, 3, 1, 0, 0, 0);
    const store = new UsageStore({ now: () => now });
    const handler = createUsageHandler({ usageStore: store });
    const makeRes = () => ({
        statusCode: 200,
        headers: {},
        set(name, value) { this.headers[name] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    });
    try {
        const a = store.create(user, {
            chatId: 'chat-1', model: 'gemini-2.5-pro', source: 'makersuite', tier: 'standard',
            region: null, stream: false, price: null,
            credentialId: 'secret:api_key_makersuite:k1', credentialLabel: 'Key 1',
        });
        now += 60_000;
        const b = store.create(user, {
            chatId: null, model: 'gemini-2.5-flash', source: 'vertexai', tier: 'standard',
            region: 'global', stream: true, price: null,
            credentialId: 'secret:vertexai_service_account_json:sa1', credentialLabel: 'SA 1',
            requestOrigin: 'bridge',
        });
        now += 60_000;
        const c = store.create(user, {
            chatId: 'chat-1', model: 'gemini-2.5-pro', source: 'makersuite', tier: 'standard',
            region: null, stream: false, price: null,
        });

        const catalogRes = makeRes();
        handler({ query: { scope: 'catalog' }, user }, catalogRes);
        assert.equal(catalogRes.statusCode, 200);
        assert.equal(catalogRes.body.ok, true);
        assert.equal(catalogRes.body.conversations.length, 1);
        assert.equal(catalogRes.body.credentials.length, 3);

        const credRes = makeRes();
        handler({ query: { scope: 'credential', credentialId: 'secret:vertexai_service_account_json:sa1' }, user }, credRes);
        assert.equal(credRes.statusCode, 200);
        assert.deepEqual(credRes.body.records.map(r => r.id), [b.id]);

        const unassignedRes = makeRes();
        handler({ query: { scope: 'credential', credentialId: '__unassigned__' }, user }, unassignedRes);
        assert.equal(unassignedRes.statusCode, 200);
        assert.deepEqual(unassignedRes.body.records.map(r => r.id), [c.id]);

        const rangedChatRes = makeRes();
        handler({ query: { scope: 'chat', chatId: 'chat-1', from: new Date(Date.UTC(2026, 3, 1, 0, 1, 0)).toISOString() }, user }, rangedChatRes);
        assert.equal(rangedChatRes.statusCode, 200);
        assert.deepEqual(rangedChatRes.body.records.map(r => r.id), [c.id]);

        // ids rejected on non-chat scope
        for (const scope of ['credential', 'catalog']) {
            const bad = makeRes();
            handler({ query: { scope, ids: a.id }, user }, bad);
            assert.equal(bad.statusCode, 400);
            assert.equal(bad.body.code, 'INVALID_USAGE_QUERY');
        }

        // ids rejected with from/to
        for (const extra of [{ from: '0' }, { to: '9999999999999' }]) {
            const bad = makeRes();
            handler({ query: { chatId: 'chat-1', ids: a.id, ...extra }, user }, bad);
            assert.equal(bad.statusCode, 400);
            assert.equal(bad.body.code, 'INVALID_USAGE_PAGE');
        }

        // Invalid range & invalid scope
        const badRange = makeRes();
        handler({ query: { scope: 'catalog', from: '2026-04-02T00:00:00Z', to: '2026-04-01T00:00:00Z' }, user }, badRange);
        assert.equal(badRange.statusCode, 400);
        assert.equal(badRange.body.code, 'INVALID_USAGE_RANGE');

        const badScope = makeRes();
        handler({ query: { scope: 'invalid' }, user }, badScope);
        assert.equal(badScope.statusCode, 400);
        assert.equal(badScope.body.code, 'INVALID_USAGE_QUERY');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
