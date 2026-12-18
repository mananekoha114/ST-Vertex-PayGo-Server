/*
 * Copyright (c) 2026 Mana Nekoha
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

'use strict';

const {
    COMPATIBLE_ST_RANGE,
    PLUGIN_ID,
    PLUGIN_VERSION,
    PROTOCOL_VERSION,
} = require('./protocol.cjs');
const { createClientLogHandler, createReadLogsHandler } = require('./log-routes.cjs');
const { createPrepareHandler } = require('./prepare-route.cjs');
const { createUsageHandler } = require('./usage-route.cjs');
const { registerDataBackupRoutes } = require('./data-backup-routes.cjs');
const { createNativeGeminiHandler } = require('./native-gemini.cjs');
const { VERTEX_MULTI_REGIONS } = require('./vertex-regions.cjs');
const {
    createCheckUpdateHandler,
    createStartUpdateHandler,
    createUpdateStatusHandler,
} = require('./updater/routes.cjs');

function registerRoutes(router, dependencies) {
    router.get('/health', (request, response) => {
        response.set?.('Cache-Control', 'no-store');
        const isAdmin = request.user?.profile?.admin === true;
        response.json({
            ok: true,
            status: 'ok',
            pluginId: PLUGIN_ID,
            pluginVersion: PLUGIN_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            transport: 'loopback-http',
            sillyTavern: {
                version: dependencies.stRuntime.stVersion,
                compatibleRange: COMPATIBLE_ST_RANGE,
            },
            capabilities: {
                logs: isAdmin,
                clientLogging: isAdmin,
                usage: true,
                credentialUsage: true,
                nativeGemini4: Boolean(dependencies.loopbackTransport),
                vertexMultiRegions: [...VERTEX_MULTI_REGIONS],
                vertexPriorityMultiRegions: [...VERTEX_MULTI_REGIONS],
                cacheControl: true,
                cacheWritePricing: true,
                dataBackups: Boolean(dependencies.dataBackups),
                // Absent means the backend predates the panel updater; false
                // means the caller is not an administrator.
                updater: isAdmin && Boolean(dependencies.updater),
                openaiBridge: Boolean(dependencies.openaiBridge),
                openaiBridgeDebug: Boolean(dependencies.openaiBridge),
                openaiBridgeLogs: Boolean(dependencies.openaiBridge),
                openaiBridgeGateway: Boolean(dependencies.openaiBridge),
                openaiBridgePersistence: Boolean(dependencies.openaiBridge?.persistenceEnabled),
            },
        });
    });
    router.get('/logs', createReadLogsHandler(dependencies));
    router.get('/usage', createUsageHandler(dependencies));
    router.get('/update', createCheckUpdateHandler(dependencies));
    router.get('/update/status', createUpdateStatusHandler(dependencies));
    router.post('/logs/client', createClientLogHandler(dependencies));
    router.post('/prepare', createPrepareHandler(dependencies));
    if (dependencies.loopbackTransport) {
        router.post('/native-gemini/generate', createNativeGeminiHandler({
            runtime: dependencies.stRuntime,
            loopbackTransport: dependencies.loopbackTransport,
        }));
    }
    router.post('/update', createStartUpdateHandler(dependencies));
    if (dependencies.dataBackups) registerDataBackupRoutes(router, dependencies.dataBackups);
    if (dependencies.openaiBridge) {
        router.get('/openai-bridge', (request, response) => dependencies.openaiBridge.get(request, response));
        router.post('/openai-bridge', (request, response) => dependencies.openaiBridge.update(request, response));
        router.get('/openai-bridge/logs', (request, response) => dependencies.openaiBridge.getLogs(request, response));
        router.post('/openai-bridge/logs/clear', (request, response) => dependencies.openaiBridge.clearLogs(request, response));
    }
    router.use('/rejected', (_request, response) => response.status(503).json({
        error: true,
        code: 'PAYGO_REQUEST_BLOCKED',
        message: 'The Vertex PayGo request was blocked before proxy preparation completed.',
    }));
}

module.exports = { registerRoutes };
