/*
 * Copyright (c) 2026 Mana Nekoha
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

'use strict';

const { buildPayGoHeaders } = require('./header-policy.cjs');
const { createHash } = require('node:crypto');
const { sendExpressError, PluginError } = require('./errors.cjs');
const { describeError } = require('./log-store.cjs');
const { PLUGIN_ID, PROTOCOL_VERSION, validatePreparePayload } = require('./protocol.cjs');
const { prepareGoogleHeaders, resolvePreparedGoogleTarget } = require('./target-policy.cjs');
const { takeProxyKey } = require('./upstream-proxy.cjs');
const { GEMINI4_MODELS, supportsCacheControlModel } = require('./gemini4-models.cjs');
const { VERTEX_MULTI_REGIONS } = require('./vertex-regions.cjs');
const EXPLICIT_SECRET_ERROR_CODES = new Set([
    'EXPLICIT_SECRET_UNSUPPORTED',
    'EXPLICIT_SECRET_NOT_FOUND',
    'EXPLICIT_SECRET_UNAVAILABLE',
]);

function resolveUserKey(user) {
    const profile = user?.profile;
    for (const value of [profile?.handle, profile?.username, profile?.id, user?.id]) {
        if (typeof value === 'string' && value.length > 0 && value.length <= 256) return `identity:${value}`;
    }
    const root = user?.directories?.root;
    if (typeof root === 'string' && root.length > 0) {
        return `directory:${createHash('sha256').update(root).digest('hex')}`;
    }
    // Real authenticated ST requests have a profile handle or user directory.
    // Keep a conservative shared bucket for minimal test/custom middleware users.
    return 'anonymous';
}

function prepareLogContext(config, startedAt, additional = undefined) {
    return {
        ...(config ? {
            model: config.model,
            provider: config.source,
            tier: config.tier,
            region: config.region,
            stream: config.stream,
            paygoOnly: config.paygoOnly,
            cacheControl: config.cacheControl,
        } : {}),
        durationMs: Date.now() - startedAt,
        ...additional,
    };
}

function createPrepareHandler({ stRuntime, ticketStore, loopbackTransport, logStore, usageStore }) {
    return async function prepareHandler(request, response) {
        const startedAt = Date.now();
        let config;
        let reservation;
        let usageReference;
        logStore?.server('info', 'prepare_started', undefined, { priority: 'low' });
        try {
            config = validatePreparePayload(request.body);
            if (!request.user?.directories || typeof request.user.directories.root !== 'string' || !request.user.directories.root) {
                throw new PluginError(401, 'AUTHENTICATED_USER_REQUIRED', 'An authenticated SillyTavern user is required.');
            }

            // Reserve both global and per-user capacity before invoking the host's
            // potentially expensive credential loader. The reservation remains in
            // the limits while this async operation is in flight.
            reservation = ticketStore.reserve(resolveUserKey(request.user));

            const syntheticBody = {
                api: config.source,
                ...(config.source === 'vertexai' ? {
                    vertexai_auth_mode: config.authMode,
                    vertexai_region: config.region,
                } : {}),
            };
            if (config.expressProjectId) syntheticBody.vertexai_express_project_id = config.expressProjectId;
            if (config.secretId) syntheticBody.secret_id = config.secretId;
            if (config.reverseProxy) {
                syntheticBody.reverse_proxy = config.reverseProxy;
                syntheticBody.proxy_password = config.proxyPassword;
            } else if (config.baseUrl) {
                syntheticBody.base_url = config.baseUrl;
            }

            // Only the validated reverse-proxy settings reach the host helper.
            const syntheticRequest = {
                body: syntheticBody,
                user: { directories: request.user.directories },
            };
            const endpoint = config.stream ? 'streamGenerateContent' : 'generateContent';

            let googleConfig;
            try {
                googleConfig = await stRuntime.getGoogleApiConfig(syntheticRequest, config.model, endpoint);
            } catch (error) {
                if (error instanceof PluginError) {
                    throw error;
                }
                if (EXPLICIT_SECRET_ERROR_CODES.has(error?.code)) {
                    throw new PluginError(400, error.code, error.message, { cause: error });
                }
                throw new PluginError(
                    400,
                    config.source === 'vertexai' ? 'VERTEX_AUTH_CONFIGURATION_FAILED' : 'GOOGLE_AUTH_CONFIGURATION_FAILED',
                    'Google authentication is unavailable for this configuration.',
                    { cause: error },
                );
            }

            const upstreamBase = config.reverseProxy ?? config.baseUrl;
            const allowVertexResource = Boolean(config.baseUrl && config.source === 'vertexai');
            const { targetUrl, effectiveReverseProxy } = resolvePreparedGoogleTarget(
                googleConfig.url,
                upstreamBase ? { ...config, reverseProxy: upstreamBase, allowVertexResource } : config,
            );
            const resolvedUpstreamBase = effectiveReverseProxy ?? upstreamBase;
            const preparedHeaders = prepareGoogleHeaders(googleConfig.headers, buildPayGoHeaders(config), {
                allowUnauthenticated: Boolean(resolvedUpstreamBase),
            });
            // The host returns a Studio proxy credential as a header; the proxy
            // receives it as ?key= like SillyTavern's own chat request.
            const { headers, proxyKey } = resolvedUpstreamBase && config.source === 'makersuite'
                ? takeProxyKey(preparedHeaders) : { headers: preparedHeaders };
            if (request.aborted || response.destroyed) {
                logStore?.server('warn', 'prepare_client_disconnected', prepareLogContext(config, startedAt));
                ticketStore.release(reservation);
                reservation = undefined;
                return undefined;
            }
            const effectiveCacheControl = config.cacheControl === 'off' && supportsCacheControlModel(config.model)
                ? 'off'
                : 'default';
            try {
                usageReference = usageStore?.create(request.user, {
                    chatId: config.usageChatId ?? null,
                    model: config.model,
                    source: config.source,
                    tier: config.tier,
                    region: config.region ?? null,
                    stream: config.stream,
                    cacheControl: effectiveCacheControl,
                    price: config.usagePrice,
                    credentialId: googleConfig.credentialMeta?.credentialId ?? null,
                    credentialLabel: googleConfig.credentialMeta?.credentialLabel ?? null,
                    requestOrigin: config.usageOrigin ?? (config.usageChatId ? 'chat' : 'background'),
                });
            } catch (error) {
                logStore?.server('error', 'usage_ledger_create_failed', prepareLogContext(config, startedAt, describeError(error)), { priority: 'low' });
            }
            const issued = ticketStore.commit(reservation, {
                targetUrl,
                headers,
                source: config.source,
                ...(resolvedUpstreamBase ? { reverseProxy: resolvedUpstreamBase } : {}),
                ...(allowVertexResource ? { allowVertexResource: true } : {}),
                ...(proxyKey !== undefined ? { proxyKey } : {}),
                ...(typeof googleConfig.oauthCacheKey === 'string' && googleConfig.oauthCacheKey
                    ? { oauthCacheKey: googleConfig.oauthCacheKey }
                    : {}),
                model: config.model,
                stream: config.stream,
                endpoint,
                tier: config.tier,
                region: config.region,
                cacheControl: effectiveCacheControl,
                usageReference: usageReference ? { file: usageReference.file, id: usageReference.id } : null,
            });
            reservation = undefined;
            const proxyUrl = `${loopbackTransport.baseUrl}/proxy/${issued.ticket}`;

            response.set?.('Cache-Control', 'no-store');
            logStore?.server('info', 'prepare_succeeded', prepareLogContext(config, startedAt));
            return response.json({
                ok: true,
                protocolVersion: PROTOCOL_VERSION,
                pluginId: PLUGIN_ID,
                transport: 'loopback-http',
                nativeGemini4: true,
                nativeGemini4Models: [...GEMINI4_MODELS],
                vertexMultiRegions: [...VERTEX_MULTI_REGIONS],
                vertexPriorityMultiRegions: [...VERTEX_MULTI_REGIONS],
                supportsCacheControl: true,
                supportsCacheWritePricing: true,
                // A prepared Vertex target is always v1, with or without a proxy
                // base; the native route rewrites Gemini 4 to v1beta1 itself.
                nativeGeminiApiVersion: config.source === 'makersuite'
                    ? new URL(targetUrl).pathname.match(/\/(v1(?:beta|alpha)?)\/models\/[^/]+$/u)[1]
                    : 'v1',
                ticket: issued.ticket,
                proxySecret: issued.proxySecret,
                proxyUrl,
                expiresAt: issued.expiresAt,
                usageId: usageReference?.id ?? null,
            });
        } catch (error) {
            if (reservation) ticketStore.release(reservation);
            if (usageReference) usageStore?.update(usageReference, { status: 'failed', errorCode: error?.code || 'PREPARE_FAILED' });
            // Browser-controlled setup and 4xx rejections stay in the low-priority
            // budget; authenticated upstream OAuth 5xx/network failures use normal.
            const priority = error instanceof PluginError && error.status >= 500 ? 'normal' : 'low';
            logStore?.server('error', 'prepare_failed', prepareLogContext(config, startedAt, describeError(error)), { priority });
            return sendExpressError(response, error);
        }
    };
}

module.exports = { createPrepareHandler, resolveUserKey };
