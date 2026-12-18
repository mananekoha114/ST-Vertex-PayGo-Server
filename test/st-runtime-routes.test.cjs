/*
 * Copyright (c) 2026 Mana Nekoha
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadStRuntime } = require('../src/st-runtime.cjs');
const { registerRoutes } = require('../src/routes.cjs');

test('ST runtime loader accepts SillyTavern 1.16+ and compatible Luker hosts', async () => {
    const helper = async () => ({});
    const supportedHosts = [
        { name: 'sillytavern', version: '1.16.0' },
        { name: 'sillytavern', version: '1.18.0' },
        { name: 'sillytavern', version: '2.0.0-beta.1' },
        { name: 'luker', version: '2.7.0' },
        { name: '@funnycups/luker', version: '2.7.0' },
        { name: '@funnycups/luker', version: '2.10.0' },
    ];

    for (const host of supportedHosts) {
        const runtime = await loadStRuntime({
            rootDir: 'C:\\fake-host',
            readFile: async () => JSON.stringify(host),
            importModule: async specifier => specifier.endsWith('/secrets.js')
                ? { SECRET_KEYS: { MAKERSUITE: 'makersuite' }, readSecret: () => '' }
                : { getGoogleApiConfig: helper },
        });
        assert.equal(runtime.hostName, host.name);
        assert.equal(runtime.stVersion, host.version);
        assert.notEqual(runtime.getGoogleApiConfig, helper);
    }
});

test('ST runtime loader rejects old, unknown, malformed, or incomplete hosts', async () => {
    const helper = async () => ({});
    const unsupportedHosts = [
        { name: 'sillytavern', version: '1.15.9' },
        { name: 'sillytavern', version: 'not-a-version' },
        { name: 'luker', version: 'not-a-version' },
        { name: '@funnycups/luker', version: 'not-a-version' },
        { name: 'another-host', version: '2.7.0' },
    ];

    for (const host of unsupportedHosts) {
        await assert.rejects(loadStRuntime({
            readFile: async () => JSON.stringify(host),
            importModule: async specifier => specifier.endsWith('/secrets.js')
                ? { SECRET_KEYS: { MAKERSUITE: 'makersuite' }, readSecret: () => '' }
                : { getGoogleApiConfig: helper },
        }), { code: 'INCOMPATIBLE_SILLYTAVERN' });
    }

    await assert.rejects(loadStRuntime({
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async () => ({}),
    }), { code: 'INCOMPATIBLE_SILLYTAVERN' });
});

test('honors explicit AI Studio secrets for all supported host names', async () => {
    const calls = [];
    const helper = async request => {
        calls.push(request);
        return { url: 'https://generativelanguage.googleapis.com/v1beta/models/generateContent', headers: { 'x-goog-api-key': 'default' } };
    };
    const hosts = [
        { name: 'sillytavern', version: '1.18.0' },
        { name: 'luker', version: '2.7.0' },
        { name: '@funnycups/luker', version: '2.10.0' },
    ];
    for (const host of hosts) {
        const runtime = await loadStRuntime({
            rootDir: 'C:\\fake-host',
            readFile: async () => JSON.stringify(host),
            importModule: async specifier => specifier.endsWith('/secrets.js')
                ? {
                    SECRET_KEYS: { MAKERSUITE: 'makersuite' },
                    readSecret: (_directories, key, id) => key === 'makersuite' && id === 'selected' ? 'selected-key' : '',
                }
                : { getGoogleApiConfig: helper },
        });
        const config = await runtime.getGoogleApiConfig({ body: { api: 'makersuite', secret_id: 'selected' }, user: { directories: {} } }, 'gemini', 'generateContent');
        assert.equal(config.headers['x-goog-api-key'], 'selected-key');
    }
    assert.equal(calls.length, hosts.length);
});

test('fails closed when explicit secrets are missing or host Vertex helpers are unavailable', async () => {
    let helperCalls = 0;
    const runtime = await loadStRuntime({
        rootDir: 'C:\\fake-host',
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async specifier => specifier.endsWith('/secrets.js')
            ? { SECRET_KEYS: { MAKERSUITE: 'makersuite' }, readSecret: () => '' }
            : { getGoogleApiConfig: async () => { helperCalls++; return { headers: {} }; } },
    });
    await assert.rejects(runtime.getGoogleApiConfig({ body: { api: 'makersuite', secret_id: 'missing' }, user: { directories: {} } }), { code: 'EXPLICIT_SECRET_NOT_FOUND' });
    await assert.rejects(runtime.getGoogleApiConfig({ body: { api: 'vertexai', secret_id: 'selected', vertexai_auth_mode: 'full' }, user: { directories: {} } }), { code: 'EXPLICIT_SECRET_UNSUPPORTED' });
    assert.equal(helperCalls, 0);
});

test('explicit Vertex Express and Full secrets use the selected host secret only', async () => {
    const selectedServiceAccount = { project_id: 'selected-project', client_email: 'selected@example.test', private_key: 'selected-private' };
    const reads = [];
    const runtime = await loadStRuntime({
        rootDir: 'C:\\fake-host',
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async specifier => specifier.endsWith('/secrets.js') ? {
            SECRET_KEYS: { MAKERSUITE: 'makersuite', VERTEXAI: 'vertex-key', VERTEXAI_SERVICE_ACCOUNT: 'vertex-sa' },
            readSecret: (_directories, key, id) => {
                reads.push({ key, id });
                if (key === 'vertex-key' && id === 'express-selected') return 'selected-api-key';
                if (key === 'vertex-sa' && id === 'full-selected') return JSON.stringify(selectedServiceAccount);
                return '';
            },
        } : {
            getGoogleApiConfig: async () => { throw new Error('native helper must not select credentials'); },
            getProjectIdFromServiceAccount: account => account.project_id,
            generateJWTToken: async account => `jwt-for-${account.client_email}`,
            getAccessToken: async jwt => `access-for-${jwt}`,
        },
    });
    const express = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', secret_id: 'express-selected', vertexai_auth_mode: 'express', vertexai_region: 'us-central1', vertexai_express_project_id: 'express-project' },
        user: { directories: { root: 'user' } },
    }, 'gemini-2.5-flash', 'generateContent');
    assert.equal(express.headers['x-goog-api-key'], 'selected-api-key');
    assert.match(express.url, /projects\/express-project\/locations\/us-central1/u);

    const full = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', secret_id: 'full-selected', vertexai_auth_mode: 'full', vertexai_region: 'global' },
        user: { directories: { root: 'user' } },
    }, 'gemini-2.5-pro', 'streamGenerateContent');
    assert.equal(full.headers.Authorization, 'Bearer access-for-jwt-for-selected@example.test');
    assert.match(full.url, /projects\/selected-project\/locations\/global/u);
    assert.deepEqual(reads, [
        { key: 'vertex-key', id: 'express-selected' },
        { key: 'vertex-sa', id: 'full-selected' },
    ]);
    const bridgeRequest = { user: { directories: { root: 'user' } } };
    const selected = runtime.resolveOpenAIConnection(bridgeRequest, {
        source: 'vertexai', model: 'gemini-2.5-flash', authMode: 'full', region: 'global', secretId: 'full-selected',
    });
    assert.equal(selected.credentialSnapshot, undefined);
    assert.equal(selected.logCredential, JSON.stringify(selectedServiceAccount));
    for (const authenticate of [false, true]) {
        const config = await runtime.getOpenAIConfig(bridgeRequest, selected.connection, authenticate);
        assert.equal(config.logCredential, JSON.stringify(selectedServiceAccount));
        assert.equal(Boolean(config.headers), authenticate);
    }
});

test('bridge pins active IDs when exposed and snapshots credentials on older hosts', async () => {
    let active = 'first';
    const runtime = await loadStRuntime({
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async specifier => specifier.endsWith('/secrets.js') ? {
            SECRET_KEYS: { MAKERSUITE: 'api_key_makersuite', VERTEXAI_SERVICE_ACCOUNT: 'vertexai_service_account_json' },
            readSecretState: () => ({ api_key_makersuite: [{ id: active, active: true }] }),
            readSecret: (_directories, _key, id) => id ? `credential-${id}` : `credential-${active}`,
        } : { getGoogleApiConfig: async () => { throw new Error('Native API must not be called'); } },
    });
    const request = { user: { directories: { root: 'alice' } } };
    const selected = runtime.resolveOpenAIConnection(request, { source: 'makersuite', model: 'gemini-2.5-flash' });
    assert.equal(selected.connection.secretId, 'first');
    assert.equal(selected.logCredential, 'credential-first');
    active = 'second';
    assert.equal((await runtime.getOpenAIConfig(request, selected.connection)).headers.Authorization, 'Bearer credential-first');
    assert.equal((await runtime.getOpenAIConfig(request, selected.connection)).logCredential, 'credential-first');
    assert.equal(selected.credentialSnapshot, undefined);

    const oldRuntime = await loadStRuntime({
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async specifier => specifier.endsWith('/secrets.js') ? {
            SECRET_KEYS: { MAKERSUITE: 'api_key_makersuite' },
            readSecretState: () => ({ api_key_makersuite: true }),
            readSecret: () => `credential-${active}`,
        } : { getGoogleApiConfig: async () => { throw new Error('Native API must not be called'); } },
    });
    const snapshot = oldRuntime.resolveOpenAIConnection(request, { source: 'makersuite', model: 'gemini-2.5-flash' });
    assert.equal((await oldRuntime.getOpenAIConfig(request, snapshot.connection, true, snapshot.credentialSnapshot)).headers.Authorization, 'Bearer credential-second');
    active = 'third';
    await assert.rejects(oldRuntime.getOpenAIConfig(request, snapshot.connection, true, snapshot.credentialSnapshot), { code: 'GOOGLE_CONNECTION_CHANGED' });
});

test('route registration exposes handshake, prepare, and fail-closed sink', () => {
    const routes = { get: [], post: [], use: [] };
    const logEvents = [];
    const router = {
        get(path, handler) { routes.get.push({ path, handler }); },
        post(path, handler) { routes.post.push({ path, handler }); },
        use(path, handler) { routes.use.push({ path, handler }); },
    };
    registerRoutes(router, {
        stRuntime: { hostName: 'sillytavern', stVersion: '1.18.0' },
        ticketStore: {},
        loopbackTransport: {},
        logStore: {
            server(level, event, context) { logEvents.push({ level, event, context }); },
        },
    });
    assert.deepEqual(routes.get.map(route => route.path), ['/health', '/logs', '/usage', '/update', '/update/status']);
    assert.deepEqual(routes.post.map(route => route.path), ['/logs/client', '/prepare', '/native-gemini/generate', '/update']);
    assert.deepEqual(routes.use.map(route => route.path), ['/rejected']);

    const response = {
        body: undefined,
        set() { return this; },
        json(value) { this.body = value; return this; },
    };
    routes.get[0].handler({ user: { profile: { admin: true } } }, response);
    assert.equal(response.body.ok, true);
    assert.equal(response.body.protocolVersion, 3);
    assert.equal(response.body.transport, 'loopback-http');
    assert.equal(response.body.pluginVersion, '0.6.3');
    assert.equal(response.body.sillyTavern.compatibleRange, '>=1.16.0');
    assert.deepEqual(response.body.capabilities, { logs: true, clientLogging: true, usage: true, credentialUsage: true, nativeGemini4: true, vertexMultiRegions: ['us', 'eu'], vertexPriorityMultiRegions: ['us', 'eu'], cacheControl: true, cacheWritePricing: true, dataBackups: false, updater: false, openaiBridge: false, openaiBridgeDebug: false, openaiBridgeLogs: false, openaiBridgeGateway: false, openaiBridgePersistence: false });
    assert.equal(Object.hasOwn(response.body, 'port'), false);
    assert.deepEqual(logEvents, []);

    const nonAdminResponse = {
        body: undefined,
        set() { return this; },
        json(value) { this.body = value; return this; },
    };
    routes.get[0].handler({ user: { profile: { admin: false } } }, nonAdminResponse);
    assert.equal(nonAdminResponse.body.capabilities.logs, false);
    assert.equal(nonAdminResponse.body.capabilities.clientLogging, false);
    assert.equal(nonAdminResponse.body.capabilities.usage, true);
    assert.equal(nonAdminResponse.body.capabilities.openaiBridge, false);
    assert.deepEqual(logEvents, []);
});

test('health advertises the bridge only when its management routes are installed', () => {
    const handlers = new Map();
    const router = { get(path, handler) { handlers.set(`GET ${path}`, handler); }, post(path, handler) { handlers.set(`POST ${path}`, handler); }, use() {} };
    const openaiBridge = { get() {}, update() {}, persistenceEnabled: true };
    registerRoutes(router, { stRuntime: { stVersion: '1.18.0' }, openaiBridge });
    assert.equal(typeof handlers.get('GET /openai-bridge'), 'function');
    assert.equal(typeof handlers.get('POST /openai-bridge'), 'function');
    const response = { set() { return this; }, json(value) { this.body = value; return this; } };
    handlers.get('GET /health')({ user: {} }, response);
    assert.equal(response.body.capabilities.openaiBridge, true);
    assert.equal(response.body.capabilities.openaiBridgeDebug, true);
    assert.equal(response.body.capabilities.openaiBridgeLogs, true);
    assert.equal(response.body.capabilities.openaiBridgeGateway, true);
    assert.equal(response.body.capabilities.openaiBridgePersistence, true);
});
test('Luker follows its authoritative settings repository using only the trusted owner handle', async () => {
    for (const host of [{ name: 'luker', version: '2.7.0' }, { name: '@funnycups/luker', version: '2.10.0' }]) {
        for (const method of ['get', 'load']) {
            const owners = []; const saved = { main_api: 'openai' }; let broken = false;
            const runtime = await loadStRuntime({ rootDir: 'C:\\fake-luker', readFile: async () => JSON.stringify(host), fileExists: () => true,
                importModule: async specifier => specifier.endsWith('/storage/index.js') ? { getSettingsRepo: () => ({ [method]: async handle => { owners.push(handle); if (broken) throw new Error('Database secret'); return saved; } }) }
                    : specifier.endsWith('/secrets.js') ? { SECRET_KEYS: { MAKERSUITE: 'key' }, readSecret: () => '' } : { getGoogleApiConfig: async () => ({}) },
            });
            assert.equal(await runtime.readSavedSettings('alice'), saved); assert.deepEqual(owners, ['alice']);
            await assert.rejects(runtime.readSavedSettings(undefined), { code: 'BRIDGE_FOLLOW_SETTINGS_UNAVAILABLE' }); assert.deepEqual(owners, ['alice']);
            broken = true;
            await assert.rejects(runtime.readSavedSettings('alice'), cause => cause.code === 'BRIDGE_FOLLOW_SETTINGS_UNAVAILABLE' && !cause.message.includes('Database secret'));
        }
    }
});
test('only absent Luker storage or SillyTavern uses file follow; existing broken storage stays authoritative', async () => {
    for (const [name, version, exists, broken] of [
        ['luker', '2.7.0', false, false],
        ['@funnycups/luker', '2.10.0', false, false],
        ['sillytavern', '1.18.0', true, false],
        ['luker', '2.7.0', true, true],
        ['@funnycups/luker', '2.10.0', true, true],
    ]) {
        let storageImports = 0;
        const runtime = await loadStRuntime({ readFile: async () => JSON.stringify({ name, version }), fileExists: () => exists,
            importModule: async specifier => {
                if (specifier.endsWith('/storage/index.js')) { storageImports++; throw new Error('Storage dependency unavailable'); }
                return specifier.endsWith('/secrets.js') ? { SECRET_KEYS: { MAKERSUITE: 'key' }, readSecret: () => '' } : { getGoogleApiConfig: async () => ({}) };
            },
        });
        assert.equal(typeof runtime.readSavedSettings === 'function', broken);
        assert.equal(storageImports, broken ? 1 : 0);
        if (broken) await assert.rejects(runtime.readSavedSettings('alice'), { code: 'BRIDGE_FOLLOW_SETTINGS_UNAVAILABLE' });
    }
});

test('bridge startup enumerates trusted enabled accounts and supports account-free hosts', async () => {
    for (const host of [{ name: 'sillytavern', version: '2.7.0' }, { name: 'luker', version: '2.7.0' }, { name: '@funnycups/luker', version: '2.10.0' }]) {
        for (const accountsEnabled of [true, false]) {
            const requested = []; let registryReads = 0;
            const runtime = await loadStRuntime({ rootDir: 'C:/fake-host',
                readFile: async () => JSON.stringify(host), fileExists: () => false,
                importModule: async specifier => {
                    if (specifier.endsWith('/users.js')) return {
                        getAllEnabledUsers: async () => { registryReads++; return [{ handle: 'alice', enabled: true }, { handle: 'disabled', enabled: false }]; },
                        getUserDirectories: handle => { requested.push(handle); return { root: require('node:path').resolve('data', handle), secrets: handle + '/secrets.json' }; },
                    };
                    if (specifier.endsWith('/util.js')) return { getConfigValue(key, fallback, type) { assert.equal(key, 'enableUserAccounts'); assert.equal(type, 'boolean'); return accountsEnabled; } };
                    if (specifier.endsWith('/constants.js')) return { DEFAULT_USER: { handle: 'default-user', enabled: true, unrelatedPrivateField: 'not copied' } };
                    if (specifier.endsWith('/secrets.js')) return { SECRET_KEYS: {}, readSecret: () => '' };
                    return { getGoogleApiConfig: async () => ({}) };
                },
            });
            const owners = await runtime.listBridgeUsers();
            const handle = accountsEnabled ? 'alice' : 'default-user';
            assert.deepEqual(requested, [handle]); assert.equal(registryReads, accountsEnabled ? 1 : 0);
            assert.deepEqual(owners, [{ user: { directories: { root: require('node:path').resolve('data', handle), secrets: handle + '/secrets.json' }, profile: { handle } } }]);
        }
    }
});

test('bridge user enumeration never falls back to a different user after host registry errors', async () => {
    for (const failure of ['import', 'registry', 'directory', 'missing-helper']) {
        const runtime = await loadStRuntime({ rootDir: 'C:/fake-host', fileExists: () => false,
            readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.19.0' }),
            importModule: async specifier => {
                if (specifier.endsWith('/users.js')) {
                    if (failure === 'import') throw new Error('private registry diagnostic');
                    if (failure === 'missing-helper') return {};
                    return { getAllEnabledUsers: async () => {
                        if (failure === 'registry') throw new Error('private database diagnostic');
                        return [{ handle: 'alice', enabled: true }];
                    }, getUserDirectories: () => ({ root: 'relative/untrusted' }) };
                }
                if (specifier.endsWith('/util.js')) return { getConfigValue: () => true };
                if (specifier.endsWith('/constants.js')) return { DEFAULT_USER: { handle: 'default-user' } };
                if (specifier.endsWith('/secrets.js')) return { SECRET_KEYS: {}, readSecret: () => '' };
                return { getGoogleApiConfig: async () => ({}) };
            },
        });
        await assert.rejects(runtime.listBridgeUsers(), error => error.code === 'BRIDGE_USERS_UNAVAILABLE' && !error.message.includes('private'));
    }
});

test('data backups use all trusted accounts and the host retention configuration', async () => {
    for (const enabled of [false, true]) {
        const directory = require('node:path');
        const runtime = await loadStRuntime({ rootDir: '/fake-host', fileExists: () => false,
            readFile: async () => JSON.stringify({ name: 'luker', version: '2.8.0' }),
            importModule: async specifier => {
                if (specifier.endsWith('/users.js')) return { getAllUserHandles: async () => ['alice', 'disabled'],
                    getUserDirectories: handle => ({ root: directory.resolve('data', handle), backups: directory.resolve('data', handle, 'backups') }) };
                if (specifier.endsWith('/util.js')) return { getConfigValue: key => key === 'enableUserAccounts' ? enabled : 3 };
                if (specifier.endsWith('/constants.js')) return { DEFAULT_USER: { handle: 'default-user' } };
                if (specifier.endsWith('/secrets.js')) return { SECRET_KEYS: {}, readSecret() {} };
                return { getGoogleApiConfig() {} };
            },
        });
        const context = await runtime.dataBackupContext();
        assert.equal(context.retention, 3);
        assert.deepEqual(context.users.map(user => user.user.profile.handle), enabled ? ['alice', 'disabled'] : ['default-user']);
    }
});

test('data backup routes and capability are installed together', () => {
    const routes = { get: [], post: [] };
    const router = { get(p, h) { routes.get.push([p, h]); }, post(p, h) { routes.post.push([p, h]); }, use() {} };
    registerRoutes(router, { stRuntime: { stVersion: '2.8.0' }, dataBackups: {} });
    assert.deepEqual(routes.get.map(([p]) => p), ['/health', '/logs', '/usage', '/update', '/update/status', '/data-backups']);
    assert.deepEqual(routes.post.map(([p]) => p), ['/logs/client', '/prepare', '/update', '/data-restore', '/data-restore/cancel']);
    const response = { set() {}, json(body) { this.body = body; } };
    routes.get[0][1]({ user: {} }, response);
    assert.equal(response.body.capabilities.dataBackups, true);
    assert.deepEqual(response.body.capabilities.vertexMultiRegions, ['us', 'eu']);
});

test('missing active secrets fail with specific 400 codes and explicit secret_id infers Express vs Full without cross-mode bleed on implicit requests', async () => {
    const serviceAccount = {
        project_id: 'profile-project',
        client_email: 'profile@profile-project.iam.gserviceaccount.com',
        private_key: 'test-private-key',
    };
    let tokenCalls = 0;
    const secrets = {
        'vertex-sa:sa-uuid': JSON.stringify(serviceAccount),
        'vertex-key:express-uuid': 'express-api-key-value',
    };
    const runtime = await loadStRuntime({
        rootDir: 'C:\\fake-host',
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async specifier => specifier.endsWith('/secrets.js') ? {
            SECRET_KEYS: { MAKERSUITE: 'makersuite', VERTEXAI: 'vertex-key', VERTEXAI_SERVICE_ACCOUNT: 'vertex-sa' },
            readSecret: (_directories, key, id) => secrets[id ? `${key}:${id}` : `${key}:active`] || '',
        } : {
            getGoogleApiConfig: async () => ({
                url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
                headers: { 'Content-Type': 'application/json' },
            }),
            getProjectIdFromServiceAccount: account => account.project_id,
            generateJWTToken: async account => `jwt-${account.client_email}`,
            getAccessToken: async jwt => `token-${++tokenCalls}-${jwt}`,
        },
    });
    const user = { directories: { root: 'C:\\users\\alice' } };

    // Missing implicit secrets return explicit 400 codes instead of falling through to 500 UNSAFE_GOOGLE_HEADERS.
    await assert.rejects(
        runtime.getGoogleApiConfig({ body: { api: 'makersuite' }, user }, 'gemini-2.5-flash', 'generateContent'),
        { status: 400, code: 'GOOGLE_SECRET_MISSING' },
    );
    await assert.rejects(
        runtime.getGoogleApiConfig({ body: { api: 'vertexai', vertexai_auth_mode: 'express' }, user }, 'gemini-2.5-flash', 'generateContent'),
        { status: 400, code: 'VERTEX_SECRET_MISSING', details: { authMode: 'express' } },
    );
    await assert.rejects(
        runtime.getGoogleApiConfig({ body: { api: 'vertexai', vertexai_auth_mode: 'full' }, user }, 'gemini-2.5-flash', 'generateContent'),
        { status: 400, code: 'VERTEX_SECRET_MISSING', details: { authMode: 'full' } },
    );

    // Implicit mode never crosses buckets even when the other bucket has an active credential.
    secrets['vertex-sa:active'] = JSON.stringify(serviceAccount);
    await assert.rejects(
        runtime.getGoogleApiConfig({ body: { api: 'vertexai', vertexai_auth_mode: 'express' }, user }, 'gemini-2.5-flash', 'generateContent'),
        { status: 400, code: 'VERTEX_SECRET_MISSING', details: { authMode: 'express' } },
    );

    // Explicit secret_id belonging to VERTEXAI_SERVICE_ACCOUNT succeeds even when background caller defaulted authMode to 'express'.
    const inferredFull = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', secret_id: 'sa-uuid', vertexai_auth_mode: 'express', vertexai_region: 'global' },
        user,
    }, 'gemini-2.5-pro', 'generateContent');
    assert.equal(inferredFull.headers.Authorization, 'Bearer token-1-jwt-profile@profile-project.iam.gserviceaccount.com');
    assert.match(inferredFull.url, /projects\/profile-project\/locations\/global/u);
    assert.equal(typeof inferredFull.oauthCacheKey, 'string');

    // Second call reuses the cached token; invalidation forces a fresh token exchange.
    const cachedFull = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', secret_id: 'sa-uuid', vertexai_auth_mode: 'full', vertexai_region: 'global' },
        user,
    }, 'gemini-2.5-pro', 'generateContent');
    assert.equal(cachedFull.headers.Authorization, inferredFull.headers.Authorization);
    assert.equal(tokenCalls, 1);

    runtime.invalidateOAuthToken(inferredFull.oauthCacheKey);
    const refreshedFull = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', secret_id: 'sa-uuid', vertexai_auth_mode: 'full', vertexai_region: 'global' },
        user,
    }, 'gemini-2.5-pro', 'generateContent');
    assert.equal(refreshedFull.headers.Authorization, 'Bearer token-2-jwt-profile@profile-project.iam.gserviceaccount.com');
    assert.equal(tokenCalls, 2);

    // Explicit secret_id belonging to VERTEXAI Express succeeds even when authMode was 'full'.
    const inferredExpress = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', secret_id: 'express-uuid', vertexai_auth_mode: 'full', vertexai_region: 'us-central1' },
        user,
    }, 'gemini-2.5-flash', 'generateContent');
    assert.equal(inferredExpress.headers['x-goog-api-key'], 'express-api-key-value');

    // Multi-regions (us, eu) build REP endpoints on Full/inferred-Full and reject Express before or after secret_id inference.
    for (const region of ['us', 'eu']) {
        await assert.rejects(
            runtime.getGoogleApiConfig({ body: { api: 'vertexai', vertexai_auth_mode: 'express', vertexai_region: region }, user }, 'gemini-3.8-flash', 'generateContent'),
            { status: 400, code: 'VERTEX_MULTI_REGION_REQUIRES_FULL_AUTH', details: { authMode: 'express', region } },
        );
        await assert.rejects(
            runtime.getGoogleApiConfig({ body: { api: 'vertexai', secret_id: 'express-uuid', vertexai_auth_mode: 'full', vertexai_region: region }, user }, 'gemini-3.8-flash', 'generateContent'),
            { status: 400, code: 'VERTEX_MULTI_REGION_REQUIRES_FULL_AUTH', details: { authMode: 'express', region } },
        );
        const multiFull = await runtime.getGoogleApiConfig({
            body: { api: 'vertexai', secret_id: 'sa-uuid', vertexai_auth_mode: 'express', vertexai_region: region },
            user,
        }, 'gemini-4-hydrogen', 'generateContent');
        assert.equal(
            multiFull.url,
            `https://aiplatform.${region}.rep.googleapis.com/v1/projects/profile-project/locations/${region}/publishers/google/models/gemini-4-hydrogen:generateContent`,
        );
        for (const authenticate of [false, true]) {
            const oai = await runtime.getOpenAIConfig(
                { user },
                { source: 'vertexai', model: 'gemini-3.8-flash', authMode: 'full', region, secretId: 'sa-uuid' },
                authenticate,
            );
            assert.equal(
                oai.target,
                `https://aiplatform.${region}.rep.googleapis.com/v1/projects/profile-project/locations/${region}/endpoints/openapi/chat/completions`,
            );
        }
    }

    runtime.clearOAuthCache();
    const afterClear = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', secret_id: 'sa-uuid', vertexai_auth_mode: 'full', vertexai_region: 'global' },
        user,
    }, 'gemini-2.5-pro', 'generateContent');
    assert.equal(afterClear.headers.Authorization, 'Bearer token-3-jwt-profile@profile-project.iam.gserviceaccount.com');
});

test('st-runtime resolves non-sensitive credentialMeta for reverse proxy, SecretManager, Vertex fallback, base_url, and legacy secrets', async () => {
    const rawStudioKey = 'AIzaSy-secret-studio-key-12345';
    const rawExpressKey = 'AQ.express-secret-key-67890';
    const saPrivateKey = '-----BEGIN PRIVATE KEY-----\nSUPERSECRETKEYDATA\n-----END PRIVATE KEY-----\n';
    const saJson = JSON.stringify({
        project_id: 'meta-project',
        client_email: 'meta@meta-project.iam.gserviceaccount.com',
        private_key: saPrivateKey,
    });
    const longLabel = `   ${'L'.repeat(150)}   `;

    class FakeSecretManager {
        constructor(directories) {
            this.directories = directories;
        }
        getSecretState() {
            return {
                api_key_makersuite: [
                    { id: 'ms-active', active: true, label: '  Personal AI Studio  ' },
                    { id: 'ms-leaked', active: false, label: `key:${rawStudioKey}` },
                    { id: 'ms-long', active: false, label: longLabel },
                ],
                api_key_vertexai: [
                    { id: 'vx-express', active: true, label: 'Express Primary' },
                ],
                vertexai_service_account_json: [
                    { id: 'vx-sa', active: true, label: 'Prod Vertex SA' },
                    { id: 'vx-sa-leaked', active: false, label: `leaked ${saPrivateKey}` },
                ],
            };
        }
    }

    const runtime = await loadStRuntime({
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async specifier => {
            if (specifier.endsWith('/secrets.js')) {
                return {
                    SECRET_KEYS: {
                        MAKERSUITE: 'api_key_makersuite',
                        VERTEXAI: 'api_key_vertexai',
                        VERTEXAI_SERVICE_ACCOUNT: 'vertexai_service_account_json',
                    },
                    SecretManager: FakeSecretManager,
                    readSecret: (_directories, key, id) => {
                        if (key === 'api_key_makersuite') {
                            return ['ms-active', 'ms-leaked', 'ms-long', undefined, ''].includes(id) ? rawStudioKey : '';
                        }
                        if (key === 'api_key_vertexai') {
                            return ['vx-express', undefined, ''].includes(id) ? rawExpressKey : '';
                        }
                        if (key === 'vertexai_service_account_json') {
                            return ['vx-sa', 'vx-sa-leaked', undefined, ''].includes(id) ? saJson : '';
                        }
                        return '';
                    },
                };
            }
            return {
                getGoogleApiConfig: async (request, model, endpoint) => ({
                    url: request.body.reverse_proxy
                        ? `${request.body.reverse_proxy.replace(/\/+$/u, '')}/v1beta/models/${model}:${endpoint}`
                        : `https://generativelanguage.googleapis.com/v1beta/models/${model}:${endpoint}`,
                    headers: { 'Content-Type': 'application/json' },
                }),
                getProjectIdFromServiceAccount: account => account.project_id,
                generateJWTToken: async () => 'jwt-meta',
                getAccessToken: async () => 'token-meta',
            };
        },
    });
    const user = { directories: { root: 'meta-user' } };

    // 1. Reverse proxy strips credentials, query, hash, trailing slashes, and never includes proxy_password.
    const proxyConfig = await runtime.getGoogleApiConfig({
        body: {
            api: 'makersuite',
            reverse_proxy: 'https://user:pass@proxy.example.com:8443/v1/google/?key=leak#frag',
            proxy_password: 'super-secret-proxy-password',
        },
        user,
    }, 'gemini-2.5-flash', 'generateContent');
    assert.deepEqual(proxyConfig.credentialMeta, {
        credentialId: 'proxy:https://proxy.example.com:8443/v1/google',
        credentialLabel: 'proxy.example.com:8443/v1/google',
    });

    const proxyRootConfig = await runtime.getGoogleApiConfig({
        body: {
            api: 'vertexai',
            reverse_proxy: 'https://gateway.example.com/',
            proxy_password: 'proxy-password-never-stored',
        },
        user,
    }, 'gemini-2.5-flash', 'generateContent');
    assert.deepEqual(proxyRootConfig.credentialMeta, {
        credentialId: 'proxy:https://gateway.example.com',
        credentialLabel: 'gateway.example.com',
    });

    // 2. Official MakerSuite active secret & custom base_url still resolve official secret metadata.
    const studioActive = await runtime.getGoogleApiConfig({
        body: { api: 'makersuite', base_url: 'https://custom-mirror.example/api' },
        user,
    }, 'gemini-2.5-flash', 'generateContent');
    assert.deepEqual(studioActive.credentialMeta, {
        credentialId: 'secret:api_key_makersuite:ms-active',
        credentialLabel: 'Personal AI Studio',
    });

    // 3. Label sanitization drops labels containing raw secret or private_key and caps length at 120.
    const studioLeaked = await runtime.getGoogleApiConfig({
        body: { api: 'makersuite', secret_id: 'ms-leaked' },
        user,
    }, 'gemini-2.5-flash', 'generateContent');
    assert.deepEqual(studioLeaked.credentialMeta, {
        credentialId: 'secret:api_key_makersuite:ms-leaked',
        credentialLabel: null,
    });
    const studioLong = await runtime.getGoogleApiConfig({
        body: { api: 'makersuite', secret_id: 'ms-long' },
        user,
    }, 'gemini-2.5-flash', 'generateContent');
    assert.equal(studioLong.credentialMeta.credentialId, 'secret:api_key_makersuite:ms-long');
    assert.equal(studioLong.credentialMeta.credentialLabel, 'L'.repeat(120));

    // 4. Vertex full <-> express fallback uses the ACTUAL matchedSecretKey.
    const fallbackFull = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', vertexai_auth_mode: 'express', vertexai_region: 'global', secret_id: 'vx-sa' },
        user,
    }, 'gemini-2.5-pro', 'generateContent');
    assert.deepEqual(fallbackFull.credentialMeta, {
        credentialId: 'secret:vertexai_service_account_json:vx-sa',
        credentialLabel: 'Prod Vertex SA',
    });
    const fallbackExpress = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', vertexai_auth_mode: 'full', vertexai_region: 'global', secret_id: 'vx-express' },
        user,
    }, 'gemini-2.5-flash', 'generateContent');
    assert.deepEqual(fallbackExpress.credentialMeta, {
        credentialId: 'secret:api_key_vertexai:vx-express',
        credentialLabel: 'Express Primary',
    });
    const saLeakedLabel = await runtime.getGoogleApiConfig({
        body: { api: 'vertexai', vertexai_auth_mode: 'full', vertexai_region: 'global', secret_id: 'vx-sa-leaked' },
        user,
    }, 'gemini-2.5-pro', 'generateContent');
    assert.deepEqual(saLeakedLabel.credentialMeta, {
        credentialId: 'secret:vertexai_service_account_json:vx-sa-leaked',
        credentialLabel: null,
    });

    // 5. resolveOpenAIConnection and getOpenAIConfig return matching credentialMeta.
    const resolvedStudio = runtime.resolveOpenAIConnection({ user }, { source: 'makersuite', model: 'gemini-2.5-flash' });
    assert.deepEqual(resolvedStudio.credentialMeta, {
        credentialId: 'secret:api_key_makersuite:ms-active',
        credentialLabel: 'Personal AI Studio',
    });
    const studioOai = await runtime.getOpenAIConfig({ user }, resolvedStudio.connection, true);
    assert.deepEqual(studioOai.credentialMeta, {
        credentialId: 'secret:api_key_makersuite:ms-active',
        credentialLabel: 'Personal AI Studio',
    });
    const resolvedVertex = runtime.resolveOpenAIConnection({ user }, { source: 'vertexai', model: 'gemini-2.5-pro', authMode: 'full', region: 'global' });
    assert.deepEqual(resolvedVertex.credentialMeta, {
        credentialId: 'secret:vertexai_service_account_json:vx-sa',
        credentialLabel: 'Prod Vertex SA',
    });
    for (const authenticate of [false, true]) {
        const vertexOai = await runtime.getOpenAIConfig({ user }, resolvedVertex.connection, authenticate);
        assert.deepEqual(vertexOai.credentialMeta, {
            credentialId: 'secret:vertexai_service_account_json:vx-sa',
            credentialLabel: 'Prod Vertex SA',
        });
    }

    // 6. Legacy flat secrets without SecretManager / array readSecretState fall back to legacy:<key>.
    const legacyRuntime = await loadStRuntime({
        readFile: async () => JSON.stringify({ name: 'sillytavern', version: '1.18.0' }),
        importModule: async specifier => specifier.endsWith('/secrets.js')
            ? {
                SECRET_KEYS: { MAKERSUITE: 'api_key_makersuite', VERTEXAI: 'api_key_vertexai', VERTEXAI_SERVICE_ACCOUNT: 'vertexai_service_account_json' },
                readSecretState: () => ({ api_key_makersuite: true }),
                readSecret: () => rawStudioKey,
            }
            : {
                getGoogleApiConfig: async (_req, model, endpoint) => ({
                    url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:${endpoint}`,
                    headers: { 'Content-Type': 'application/json' },
                }),
            },
    });
    const legacyGoogle = await legacyRuntime.getGoogleApiConfig({ body: { api: 'makersuite' }, user }, 'gemini-2.5-flash', 'generateContent');
    assert.deepEqual(legacyGoogle.credentialMeta, { credentialId: 'legacy:api_key_makersuite', credentialLabel: null });
    const legacyBridge = legacyRuntime.resolveOpenAIConnection({ user }, { source: 'makersuite', model: 'gemini-2.5-flash' });
    assert.deepEqual(legacyBridge.credentialMeta, { credentialId: 'legacy:api_key_makersuite', credentialLabel: null });
    const legacyOai = await legacyRuntime.getOpenAIConfig({ user }, legacyBridge.connection, true, legacyBridge.credentialSnapshot);
    assert.deepEqual(legacyOai.credentialMeta, { credentialId: 'legacy:api_key_makersuite', credentialLabel: null });
});
