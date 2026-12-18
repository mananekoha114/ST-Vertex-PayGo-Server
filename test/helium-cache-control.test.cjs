'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable, Writable } = require('node:stream');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    GEMINI4_MODELS,
    isGemini4Model,
    supportsCacheControlModel,
    maxThinkingLevel,
    minThinkingLevel,
    dropsMismatchedSignatures,
} = require('../src/gemini4-models.cjs');
const { buildNativeGeminiBody } = require('../src/native-gemini.cjs');
const { runGemini4Transport } = require('../src/gemini4-transport.cjs');
const { createProxyHandler } = require('../src/proxy-handler.cjs');
const { createPrepareHandler } = require('../src/prepare-route.cjs');
const { TicketStore } = require('../src/ticket-store.cjs');
const { UsageStore } = require('../src/usage-store.cjs');
const { validatePreparePayload, validateUsagePrice } = require('../src/protocol.cjs');
const { sanitizeUsage, normalizeOpenAIUsage } = require('../src/usage-capture.cjs');
const { toGeminiRequest, createGeminiResponseTransform } = require('../src/gemini-openai.cjs');

const fakeRuntime = {
    async getNativeGeminiHelpers() {
        return {
            GEMINI_SAFETY: [],
            VERTEX_SAFETY: [],
            postProcessPrompt: messages => messages,
            convertGooglePrompt: messages => ({
                contents: messages.map(msg => ({
                    role: msg.role === 'assistant' ? 'model' : 'user',
                    parts: [{ text: String(msg.content ?? '') }],
                })),
            }),
        };
    },
};

test('gemini-helium and alias gemini-4-helium are native Gemini 4 models with MINIMAL/XHIGH and Vertex DROP', async () => {
    for (const model of ['gemini-helium', 'gemini-4-helium']) {
        assert.equal(GEMINI4_MODELS.includes(model), true);
        assert.equal(isGemini4Model(model), true);
        assert.equal(supportsCacheControlModel(model), true);
        assert.equal(minThinkingLevel(model), 'MINIMAL');
        assert.equal(maxThinkingLevel(model), 'XHIGH');
        assert.equal(dropsMismatchedSignatures(model, 'vertexai'), true);
        assert.equal(dropsMismatchedSignatures(model, 'makersuite'), false);

        const vertexMinimal = await buildNativeGeminiBody({
            model,
            chat_completion_source: 'vertexai',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 1024,
            reasoning_effort: 'minimal',
            include_reasoning: true,
        }, fakeRuntime);
        assert.equal(vertexMinimal.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');
        assert.equal(vertexMinimal.generationConfig.thinkingConfig.includeThoughts, false);
        assert.equal(vertexMinimal.generationConfig.thinkingConfig.prefixMismatchBehavior, 'DROP');

        const aiStudioMax = await buildNativeGeminiBody({
            model,
            chat_completion_source: 'makersuite',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 1024,
            reasoning_effort: 'max',
            include_reasoning: true,
        }, fakeRuntime);
        assert.equal(aiStudioMax.generationConfig.thinkingConfig.thinkingLevel, 'XHIGH');
        assert.equal(aiStudioMax.generationConfig.thinkingConfig.includeThoughts, true);
        assert.equal(aiStudioMax.generationConfig.thinkingConfig.prefixMismatchBehavior, undefined);
    }
    assert.equal(supportsCacheControlModel('gemini-3.8-flash'), false);
    assert.equal(supportsCacheControlModel('gemini-2.5-pro'), false);
});

test('protocol validates cacheControl and extended cache-write usagePrice fields', () => {
    const base = {
        protocolVersion: 3,
        chat_completion_source: 'vertexai',
        model: 'gemini-4-helium',
        stream: true,
        tier: 'standard',
        paygoOnly: false,
        vertexai_auth_mode: 'full',
        vertexai_region: 'eu',
    };
    assert.equal(validatePreparePayload(base).cacheControl, 'default');
    assert.equal(validatePreparePayload({ ...base, cacheControl: 'off' }).cacheControl, 'off');
    assert.throws(() => validatePreparePayload({ ...base, cacheControl: 'auto' }), { code: 'INVALID_PREPARE_REQUEST' });

    const validPrice = validateUsagePrice({
        input: 1.5,
        cachedInput: 0.075,
        cacheWriteInput: 1.875,
        cacheWriteEffectiveFrom: '2027-01-12',
        cacheWriteMinTokens: 4096,
        output: 7.5,
    });
    assert.deepEqual(validPrice, {
        input: 1.5,
        cachedInput: 0.075,
        cacheWriteInput: 1.875,
        cacheWriteEffectiveFrom: '2027-01-12',
        cacheWriteMinTokens: 4096,
        output: 7.5,
    });
    assert.throws(() => validateUsagePrice({ input: 1.5, cachedInput: 0.075, output: 7.5, cacheWriteEffectiveFrom: '2027-01-12' }), { code: 'INVALID_PREPARE_REQUEST' });
    assert.throws(() => validateUsagePrice({ input: 1.5, cachedInput: 0.075, output: 7.5, cacheWriteInput: 1.875, cacheWriteEffectiveFrom: '2027-02-30' }), { code: 'INVALID_PREPARE_REQUEST' });
    assert.throws(() => validateUsagePrice({ input: 1.5, cachedInput: 0.075, output: 7.5, cacheWriteInput: 1.875, cacheWriteMinTokens: 0 }), { code: 'INVALID_PREPARE_REQUEST' });
    assert.throws(() => validateUsagePrice({ input: 1.5, cachedInput: 0.075, output: 7.5, cacheWriteInput: -1 }), { code: 'INVALID_PREPARE_REQUEST' });
});

test('gemini4-transport injects cache_control: { mode: "off" } across continuation hops and strips conflicting cacheControl', async () => {
    for (const model of ['gemini-helium', 'gemini-4-helium']) {
        const sent = [];
        const urls = [];
        const replies = [
            { candidates: [{ content: { role: 'model', parts: [{ text: 'part1' }] }, finishReason: 'CONTINUATION' }], continuationToken: 'tok1', usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 10, cacheWriteTokenCount: 0 } },
            { candidates: [{ content: { role: 'model', parts: [{ text: 'part2' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 15, cacheWriteTokenCount: 0 } },
        ];
        const response = new Writable({ write(_chunk, _enc, done) { done(); } });
        response.writeHead = () => { response.headersSent = true; };
        const ticketData = { model, region: 'global', stream: false, headers: {}, source: 'vertexai', cacheControl: 'off' };
        const target = `https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:generateContent`;
        await runGemini4Transport({
            request: Readable.from([Buffer.from(JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
                generationConfig: { maxOutputTokens: 100 },
                cacheControl: { mode: 'AUTO' },
            }))]),
            response,
            ticketData,
            target,
            maxBodyBytes: 100000,
            upstreamTimeoutMs: 1000,
            upstreamRequest(url, _options, callback) {
                urls.push(url.pathname);
                const req = new EventEmitter();
                req.setTimeout = () => {};
                req.destroy = () => {};
                req.end = bytes => {
                    sent.push(JSON.parse(bytes));
                    const reply = replies.shift();
                    const incoming = Readable.from([Buffer.from(JSON.stringify(reply))]);
                    incoming.statusCode = 200;
                    incoming.headers = {};
                    queueMicrotask(() => callback(incoming));
                };
                return req;
            },
        });
        assert.equal(sent.length, 2);
        assert.equal(urls[0], `/v1beta1/publishers/google/models/${model}:generateContent`);
        for (const payload of sent) {
            assert.deepEqual(payload.cache_control, { mode: 'off' });
            assert.equal(Object.hasOwn(payload, 'cacheControl'), false);
        }
    }
});

test('prepare persists effective cacheControl and proxy injects cache_control only for Gemini 4 / Helium models', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paygo-cache-ctrl-'));
    const ticketStore = new TicketStore();
    const usageStore = new UsageStore();
    try {
        const makePrepare = createPrepareHandler({
            stRuntime: {
                async getGoogleApiConfig(_req, model, endpoint) {
                    return {
                        url: `https://aiplatform.googleapis.com/v1/projects/demo/locations/global/publishers/google/models/${model}:${endpoint}`,
                        headers: { Authorization: 'Bearer test-token' },
                    };
                },
            },
            ticketStore,
            loopbackTransport: { baseUrl: 'http://127.0.0.1:54321' },
            usageStore,
        });
        const runPrepare = async model => {
            let statusCode = 200;
            let body;
            await makePrepare({
                body: {
                    protocolVersion: 3,
                    chat_completion_source: 'vertexai',
                    model,
                    stream: false,
                    tier: 'standard',
                    paygoOnly: false,
                    cacheControl: 'off',
                    vertexai_auth_mode: 'full',
                    vertexai_region: 'global',
                    usageChatId: 'chat-cache-test',
                },
                user: { directories: { root: dir } },
            }, {
                set() {},
                status(code) { statusCode = code; return this; },
                json(payload) { body = payload; return this; },
            });
            assert.equal(statusCode, 200);
            return body;
        };

        const g4 = await runPrepare('gemini-4-neon-cyber-permissive');
        const g3 = await runPrepare('gemini-3.8-flash');
        const records = usageStore.list({ directories: { root: dir } }, 'chat-cache-test');
        assert.equal(records.find(r => r.id === g4.usageId).cacheControl, 'off');
        assert.equal(records.find(r => r.id === g3.usageId).cacheControl, undefined);

        const forwarded = [];
        const proxy = createProxyHandler({
            ticketStore,
            usageStore,
            upstreamRequest(_url, _options, callback) {
                const req = new EventEmitter();
                req.setTimeout = () => {};
                req.destroy = () => {};
                req.end = bytes => {
                    forwarded.push(JSON.parse(bytes.toString('utf8')));
                    const incoming = Readable.from([Buffer.from(JSON.stringify({
                        candidates: [{ content: { parts: [{ text: 'ok' }] } }],
                        usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 10 },
                    }))]);
                    incoming.statusCode = 200;
                    incoming.headers = { 'content-type': 'application/json' };
                    queueMicrotask(() => callback(incoming));
                };
                return req;
            },
        });
        const invokeProxy = (prepared, model) => new Promise(resolve => {
            const req = Readable.from([Buffer.from(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }))]);
            req.method = 'POST';
            req.url = `/proxy/${prepared.ticket}/v1/publishers/google/models/${model}:generateContent`;
            req.headers = { 'content-type': 'application/json', authorization: `Bearer ${prepared.proxySecret}` };
            const res = new Writable({ write(_c, _e, done) { done(); } });
            res.writeHead = () => {};
            res.on('finish', resolve);
            proxy(req, res);
        });
        await invokeProxy(g4, 'gemini-4-neon-cyber-permissive');
        await invokeProxy(g3, 'gemini-3.8-flash');
        assert.deepEqual(forwarded[0].cache_control, { mode: 'off' });
        assert.equal(forwarded[1].cache_control, undefined);
    } finally {
        ticketStore.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('usage-capture and OpenAI bridge handle cacheWriteTokenCount and Helium cache_control', () => {
    assert.deepEqual(sanitizeUsage({ promptTokenCount: 5000, cachedContentTokenCount: 1000, cachedContentWriteTokenCount: 4000, candidatesTokenCount: 50 }), {
        promptTokenCount: 5000,
        cachedContentTokenCount: 1000,
        cacheWriteTokenCount: 4000,
        candidatesTokenCount: 50,
    });
    assert.deepEqual(normalizeOpenAIUsage({
        prompt_tokens: 5000,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 4000 },
    }), {
        promptTokenCount: 5000,
        cachedContentTokenCount: 1000,
        cacheWriteTokenCount: 4000,
        candidatesTokenCount: 50,
    });

    const converted = toGeminiRequest({
        model: 'google/gemini-helium',
        messages: [{ role: 'user', content: 'hello' }],
        reasoning_effort: 'xhigh',
        extra_body: { google: { cache_control: { mode: 'off' } } },
    });
    assert.equal(converted.generationConfig.thinkingConfig.thinkingLevel, 'XHIGH');
    assert.deepEqual(converted.cache_control, { mode: 'off' });

    const minimalHelium = toGeminiRequest({
        model: 'google/gemini-4-helium',
        messages: [{ role: 'user', content: 'hello' }],
        reasoning_effort: 'minimal',
    });
    assert.equal(minimalHelium.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL');

    assert.throws(() => toGeminiRequest({
        model: 'google/gemini-3.8-flash',
        messages: [{ role: 'user', content: 'hello' }],
        extra_body: { google: { cache_control: { mode: 'off' } } },
    }), { code: 'GEMINI_GATEWAY_UNSUPPORTED' });

    assert.ok(createGeminiResponseTransform);
});
