/*
 * Copyright (c) 2026 Mana Nekoha
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

'use strict';

const https = require('node:https');
const http = require('node:http');
const { readBoundedStream } = require('./bounded-buffer.cjs');
const { PluginError, sendNodeError } = require('./errors.cjs');
const { describeError } = require('./log-store.cjs');
const { validatePreparedGoogleTarget } = require('./target-policy.cjs');
const { UsageCapture } = require('./usage-capture.cjs');
const { isGemini4Model, runGemini4Transport } = require('./gemini4-transport.cjs');
const { supportsCacheControlModel } = require('./gemini4-models.cjs');
const { buildUpstreamRequest, encodedModelSegment } = require('./upstream-proxy.cjs');

const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
]);

// Some servers reject chunked uploads or reserve their whole body limit for
// them, so the request body is read first and always sent with its length.
async function readRequestBody(request, maxBodyBytes) {
    const body = await readBoundedStream(request, maxBodyBytes);
    if (!body) throw new PluginError(413, 'REQUEST_BODY_TOO_LARGE', 'The proxied Google request body is too large.');
    return body;
}

// AI Studio takes its service tier in the body, and Gemini 4 / Helium models
// accept request-level cache_control opt-out in the top-level JSON body.
// Remove both spellings so an existing field cannot override the ticket.
function applyProxyBodyPolicies(body, { flex = false, disableCacheWrite = false } = {}) {
    if (!flex && !disableCacheWrite) return body;
    let value;
    try { value = JSON.parse(body.toString('utf8')); } catch { /* Rejected below. */ }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new PluginError(400, 'INVALID_GOOGLE_BODY', 'The Google request must be a JSON object.');
    }
    if (flex) {
        delete value.serviceTier;
        value.service_tier = 'flex';
    }
    if (disableCacheWrite) {
        delete value.cacheControl;
        delete value.cache_control;
        value.cache_control = { mode: 'off' };
    }
    return Buffer.from(JSON.stringify(value));
}

function getBearerSecret(header) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ') || header.length <= 7) {
        throw new PluginError(401, 'INVALID_PROXY_SECRET', 'The proxy credential is invalid.');
    }
    return header.slice(7);
}

function parseProxyPath(requestUrl) {
    let parsed;
    try {
        parsed = new URL(requestUrl, 'http://127.0.0.1');
    } catch {
        throw new PluginError(404, 'INVALID_PROXY_PATH', 'The proxy path is invalid.');
    }

    const match = /^\/proxy\/([A-Za-z0-9_-]+)\/(v1\/publishers\/google|v1(?:beta|alpha)?)\/models\/([^/]+)$/u.exec(parsed.pathname);
    if (!match) {
        throw new PluginError(404, 'INVALID_PROXY_PATH', 'The proxy path is invalid.');
    }

    try {
        return {
            parsed, ticket: match[1], modelAction: decodeURIComponent(match[3]),
            source: match[2] === 'v1/publishers/google' ? 'vertexai' : 'makersuite',
        };
    } catch {
        throw new PluginError(404, 'INVALID_PROXY_PATH', 'The proxy path is invalid.');
    }
}

function validateSuffix(parsed, modelAction, ticketData) {
    if (modelAction !== `${ticketData.model}:${ticketData.endpoint}`) {
        throw new PluginError(409, 'PROXY_REQUEST_MISMATCH', 'The proxy request does not match its ticket.');
    }
    const aiStudio = ticketData.source === 'makersuite';
    const expectedSuffix = aiStudio ? new URL(ticketData.targetUrl).pathname.match(/\/v1(?:beta|alpha)?\/models\/[^/]+$/u)?.[0]
        : `/v1/publishers/google/models/${encodedModelSegment(ticketData.model)}:${ticketData.endpoint}`;
    if (!expectedSuffix || !parsed.pathname.endsWith(expectedSuffix)) {
        throw new PluginError(409, 'PROXY_REQUEST_MISMATCH', 'The proxy provider or API version does not match its ticket.');
    }
    const keys = parsed.searchParams.getAll('key');
    if (keys.length > (aiStudio ? 1 : 0)) {
        throw new PluginError(409, 'PROXY_REQUEST_MISMATCH', 'The proxy credential query does not match its ticket.');
    }
    const queryEntries = [...parsed.searchParams.entries()].filter(([name]) => !(aiStudio && name === 'key'));
    if (ticketData.stream) {
        if (queryEntries.length !== 1 || queryEntries[0][0] !== 'alt' || queryEntries[0][1] !== 'sse') {
            throw new PluginError(409, 'PROXY_REQUEST_MISMATCH', 'The streaming proxy request does not match its ticket.');
        }
    } else if (queryEntries.length !== 0) {
        throw new PluginError(409, 'PROXY_REQUEST_MISMATCH', 'The proxy request does not match its ticket.');
    }
}

function copyUpstreamHeaders(headers) {
    const result = {};
    for (const [name, value] of Object.entries(headers || {})) {
        if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase()) && value !== undefined) {
            result[name] = value;
        }
    }
    return result;
}

function createProxyHandler({
    ticketStore,
    logStore,
    usageStore,
    upstreamRequest = (target, options, callback) => (target.protocol === 'http:' ? http : https).request(target, options, callback),
    maxBodyBytes = 500 * 1024 * 1024,
    upstreamTimeoutMs = 31 * 60_000,
    onUpstreamUnauthorized = undefined,
} = {}) {
    return function proxyHandler(request, response) {
        const startedAt = Date.now();
        let upstream;
        let logContext;
        let failureHandled = false;
        let clientGone = false;
        let terminalLogged = false;
        let usageFinalized = false;
        let usageReference;
        let usageCapture;

        const makeLogContext = additional => ({
            ...(logContext || {}),
            durationMs: Date.now() - startedAt,
            ...(additional || {}),
        });
        const logTerminal = (level, event, additional = undefined) => {
            if (terminalLogged) return;
            terminalLogged = true;
            logStore?.server(level, event, makeLogContext(additional), {
                priority: logContext ? 'normal' : 'low',
            });
        };
        const finalizeUsage = (status, errorCode, usage = undefined) => {
            if (usageFinalized || !usageReference) return;
            usageFinalized = true;
            try {
                usageStore?.update(usageReference, { status, errorCode, usage });
            } catch (error) {
                logStore?.server('error', 'usage_ledger_update_failed', makeLogContext(describeError(error)), { priority: 'low' });
            }
        };

        const fail = error => {
            if (failureHandled || clientGone) return;
            failureHandled = true;
            finalizeUsage('failed', error?.code || 'VERTEX_UPSTREAM_FAILED', usageCapture?.finish());
            logTerminal('error', 'proxy_failed', describeError(error));
            upstream?.destroy();
            sendNodeError(response, error);
        };

        // Until a ticket has been authenticated, this is browser-controlled
        // reject noise. Keep it in the bounded low-priority budget.
        logStore?.server('info', 'proxy_request_received', undefined, { priority: 'low' });
        try {
            if (request.method !== 'POST') {
                throw new PluginError(405, 'METHOD_NOT_ALLOWED', 'Only POST is accepted by the loopback proxy.');
            }
            const contentType = request.headers['content-type'];
            if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/iu.test(contentType)) {
                throw new PluginError(415, 'JSON_REQUIRED', 'The loopback proxy accepts JSON request bodies only.');
            }
            const declaredLength = Number(request.headers['content-length']);
            if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
                throw new PluginError(413, 'REQUEST_BODY_TOO_LARGE', 'The proxied Google request body is too large.');
            }

            const { parsed, ticket, modelAction, source } = parseProxyPath(request.url);
            // ST's native AI Studio serializer puts the disposable proxy secret
            // in ?key=. It never becomes the Google credential or upstream query.
            const proxySecret = source === 'makersuite'
                ? parsed.searchParams.get('key') || request.headers['x-goog-api-key'] || getBearerSecret(request.headers.authorization)
                : getBearerSecret(request.headers.authorization);
            const ticketData = ticketStore.consume(
                ticket,
                proxySecret,
                data => {
                    if (source !== (data.source || 'vertexai')) {
                        throw new PluginError(409, 'PROXY_REQUEST_MISMATCH', 'The proxy provider does not match its ticket.');
                    }
                    validateSuffix(parsed, modelAction, data);
                },
            );
            logContext = {
                model: ticketData.model,
                provider: ticketData.source || 'vertexai',
                tier: ticketData.tier,
                region: ticketData.region,
                stream: ticketData.stream,
                ...(ticketData.cacheControl ? { cacheControl: ticketData.cacheControl } : {}),
            };
            usageReference = ticketData.usageReference;

            // Revalidate the stored URL immediately before opening the socket. Tickets
            // only contain URLs produced by target-policy and cannot be client supplied.
            const target = validatePreparedGoogleTarget(ticketData.targetUrl, ticketData);

            if (isGemini4Model(ticketData.model)) {
                let aggregateUsage;
                usageCapture = { finish: () => aggregateUsage };
                runGemini4Transport({
                    request, response, ticketData, target, upstreamRequest,
                    maxBodyBytes, upstreamTimeoutMs, onUpstreamUnauthorized,
                    onUsage: (usage, complete) => {
                        aggregateUsage = usage;
                        if (complete) {
                            finalizeUsage(usage ? 'complete' : 'incomplete', usage ? undefined : 'USAGE_METADATA_MISSING', usage);
                            logTerminal('info', 'proxy_completed', { statusCode: 200 });
                        }
                    },
                }).catch(fail);
                return;
            }

            request.once('aborted', () => {
                if (clientGone) return;
                clientGone = true;
                finalizeUsage('incomplete', 'CLIENT_DISCONNECTED', usageCapture?.finish());
                logTerminal('warn', 'proxy_client_disconnected');
                upstream?.destroy();
            });
            request.once('error', error => {
                fail(new PluginError(400, 'PROXY_REQUEST_STREAM_FAILED', 'The loopback request stream failed.', { cause: error }));
            });
            response.once('close', () => {
                if (!response.writableEnded) {
                    clientGone = true;
                    finalizeUsage('incomplete', 'CLIENT_DISCONNECTED', usageCapture?.finish());
                    logTerminal('warn', 'proxy_client_disconnected');
                    upstream?.destroy();
                }
            });
            readRequestBody(request, maxBodyBytes).then(body => {
                if (clientGone || failureHandled) return;
                const payload = applyProxyBodyPolicies(body, {
                    flex: ticketData.source === 'makersuite' && ticketData.tier === 'flex',
                    disableCacheWrite: ticketData.cacheControl === 'off' && supportsCacheControlModel(ticketData.model),
                });
                const { url, headers } = buildUpstreamRequest(target, ticketData, request.headers);
                upstream = upstreamRequest(url, {
                    method: 'POST',
                    headers: { ...headers, 'Content-Length': payload.length },
                    // node:https does not follow redirects and has no implicit fetch-style
                    // response-header timeout, which is required for long Flex requests.
                }, upstreamResponse => {
                    if (response.writableEnded) {
                        clientGone = true;
                        finalizeUsage('incomplete', 'CLIENT_DISCONNECTED', usageCapture?.finish());
                        logTerminal('warn', 'proxy_client_disconnected');
                        upstreamResponse.destroy();
                        return;
                    }
                    const statusCode = upstreamResponse.statusCode || 502;
                    if (statusCode === 401 && ticketData.oauthCacheKey) {
                        onUpstreamUnauthorized?.(ticketData.oauthCacheKey);
                    }
                    if (statusCode >= 300 && statusCode < 400) {
                        // Relaying Location would let SillyTavern's outer node-fetch follow
                        // the redirect after it leaves this allowlisted transport.
                        upstreamResponse.destroy();
                        fail(new PluginError(502, 'VERTEX_REDIRECT_REJECTED', 'The Vertex AI upstream returned a redirect, which was not followed.'));
                        return;
                    }
                    const responseHeaders = copyUpstreamHeaders(upstreamResponse.headers);
                    if (upstreamResponse.statusMessage) {
                        response.writeHead(statusCode, upstreamResponse.statusMessage, responseHeaders);
                    } else {
                        response.writeHead(statusCode, responseHeaders);
                    }
                    logStore?.server(statusCode >= 400 ? 'warn' : 'info', 'proxy_upstream_response', makeLogContext({ statusCode }));
                    const encoding = upstreamResponse.headers?.['content-encoding'];
                    const compressed = Boolean(encoding && String(encoding).toLowerCase() !== 'identity');
                    if (!compressed) {
                        usageCapture = new UsageCapture({ stream: ticketData.stream });
                        upstreamResponse.on('data', chunk => {
                            try { usageCapture.write(chunk); } catch { /* Usage capture is observational. */ }
                        });
                    }
                    upstreamResponse.once('end', () => {
                        const usage = usageCapture?.finish() || null;
                        if (statusCode >= 400) finalizeUsage('failed', `UPSTREAM_HTTP_${statusCode}`, usage);
                        else if (usageCapture?.limitExceeded) finalizeUsage('incomplete', 'USAGE_CAPTURE_LIMIT', usage);
                        else if (usage) finalizeUsage('complete', undefined, usage);
                        else finalizeUsage('incomplete', compressed ? 'USAGE_COMPRESSED_RESPONSE'
                            : usageCapture?.limitExceeded ? 'USAGE_CAPTURE_LIMIT' : 'USAGE_METADATA_MISSING');
                    });
                    upstreamResponse.on('error', error => {
                        failureHandled = true;
                        finalizeUsage('incomplete', 'UPSTREAM_RESPONSE_STREAM_FAILED', usageCapture?.finish());
                        logTerminal('error', 'proxy_response_stream_failed', describeError(error));
                        response.destroy();
                    });
                    response.once('finish', () => {
                        logTerminal(statusCode >= 400 ? 'warn' : 'info', 'proxy_completed', { statusCode });
                    });
                    upstreamResponse.pipe(response);
                });
                logStore?.server('info', 'proxy_forward_started', makeLogContext());
                upstream.setTimeout?.(upstreamTimeoutMs, () => {
                    fail(new PluginError(504, 'VERTEX_UPSTREAM_TIMEOUT', 'The Vertex AI upstream request timed out.'));
                });
                upstream.on('error', error => {
                    fail(error instanceof PluginError
                        ? error
                        : new PluginError(502, 'VERTEX_UPSTREAM_FAILED', 'The Vertex AI upstream connection failed.', { cause: error }));
                });
                upstream.end(payload);
            }).catch(fail);
        } catch (error) {
            fail(error);
        }
    };
}

module.exports = {
    copyUpstreamHeaders,
    createProxyHandler,
    parseProxyPath,
    validateSuffix,
};
