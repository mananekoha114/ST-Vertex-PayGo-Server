/*
 * Copyright (c) 2026 Mana Nekoha
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

'use strict';

const { PluginError } = require('./errors.cjs');
const { isProxyModel, validateReverseProxy } = require('./upstream-proxy.cjs');
const { isVertexMultiRegion, isVertexPriorityRegion } = require('./vertex-regions.cjs');

const PROTOCOL_VERSION = 3;
const PLUGIN_ID = 'vertex-paygo';
const PLUGIN_VERSION = '0.6.2';
const COMPATIBLE_ST_RANGE = '>=1.16.0';
const TIERS = Object.freeze(['standard', 'flex', 'priority']);
const CACHE_CONTROLS = Object.freeze(['default', 'off']);
const AUTH_MODES = Object.freeze(['express', 'full']);
const USAGE_ORIGINS = Object.freeze(['chat', 'chat-background', 'background']);
const USAGE_SCOPES = Object.freeze(['chat', 'credential', 'catalog']);
const UNASSIGNED_CREDENTIAL_ID = '__unassigned__';

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_8601_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))?)?$/u;

function isCalendarDate(value) {
    if (typeof value !== 'string') return false;
    const match = CALENDAR_DATE_PATTERN.exec(value);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12) return false;
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year
        && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day;
}

function requireCanonicalString(value, field, pattern, maxLength = 128) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || value.trim() !== value || !pattern.test(value)) {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', `Invalid ${field}.`);
    }
    return value;
}

function validateChatId(value) {
    return requireCanonicalString(value, 'usage chat ID', /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u, 128);
}

function validateUsageScope(value) {
    if (value === undefined || value === null || value === '') return 'chat';
    if (typeof value !== 'string' || !USAGE_SCOPES.includes(value)) {
        throw new PluginError(400, 'INVALID_USAGE_QUERY', 'Invalid usage scope.');
    }
    return value;
}

function parseUsageTimestamp(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') {
        throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed !== value) {
        throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
    }
    if (/^\d+$/u.test(trimmed)) {
        const numeric = Number(trimmed);
        if (!Number.isSafeInteger(numeric) || numeric < 0) {
            throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
        }
        return numeric;
    }
    const match = ISO_8601_PATTERN.exec(trimmed);
    if (!match) {
        throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12) {
        throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
    }
    const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day < 1 || day > maxDay) {
        throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
    }
    if (match[4] !== undefined) {
        const hour = Number(match[4]);
        const minute = Number(match[5]);
        const second = match[6] !== undefined ? Number(match[6]) : 0;
        if (hour > 23 || minute > 59 || second > 59) {
            throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
        }
    }
    if (match[8] !== undefined) {
        const tzHour = Number(match[9]);
        const tzMinute = Number(match[10]);
        if (tzHour > 23 || tzMinute > 59) {
            throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
        }
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed)) {
        throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Invalid usage time range.');
    }
    return parsed;
}

function validateUsageRange(from, to) {
    const fromMs = parseUsageTimestamp(from);
    const toMs = parseUsageTimestamp(to);
    if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
        throw new PluginError(400, 'INVALID_USAGE_RANGE', 'Usage range start must not be after end.');
    }
    return { fromMs, toMs };
}

function validateCredentialId(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || value.length < 1 || value.length > 256 || value.trim() !== value || /[\x00-\x1f\x7f]/u.test(value)) {
        throw new PluginError(400, 'INVALID_USAGE_QUERY', 'Invalid credential ID.');
    }
    return value;
}

function validateUsageOrigin(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !USAGE_ORIGINS.includes(value)) {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid usage origin.');
    }
    return value;
}

function validateUsageIds(rawIds, { maxIds = 50 } = {}) {
    let parts;
    if (typeof rawIds === 'string') {
        parts = rawIds.split(',');
    } else if (Array.isArray(rawIds)) {
        parts = [];
        for (const entry of rawIds) {
            if (typeof entry !== 'string') {
                throw new PluginError(400, 'INVALID_USAGE_IDS', 'Invalid usage IDs.');
            }
            parts.push(...entry.split(','));
        }
    } else {
        throw new PluginError(400, 'INVALID_USAGE_IDS', 'Invalid usage IDs.');
    }
    if (parts.length === 0 || parts.length > maxIds) {
        throw new PluginError(400, 'INVALID_USAGE_IDS', `Between 1 and ${maxIds} usage IDs are required.`);
    }
    const unique = [];
    const seen = new Set();
    for (const part of parts) {
        if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(part)) {
            throw new PluginError(400, 'INVALID_USAGE_IDS', 'Invalid usage ID.');
        }
        if (!seen.has(part)) {
            seen.add(part);
            unique.push(part);
        }
    }
    if (unique.length === 0 || unique.length > maxIds) {
        throw new PluginError(400, 'INVALID_USAGE_IDS', `Between 1 and ${maxIds} usage IDs are required.`);
    }
    return unique;
}

function validateCacheControl(value) {
    if (value === undefined || value === null || value === '') return 'default';
    if (typeof value !== 'string' || !CACHE_CONTROLS.includes(value)) {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid cacheControl.');
    }
    return value;
}

function validateUsagePrice(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid usage price.');
    }
    const allowed = new Set([
        'input', 'cachedInput', 'cacheWriteInput', 'cacheWriteEffectiveFrom', 'cacheWriteMinTokens',
        'output', 'longContextThreshold', 'longInput', 'longCachedInput', 'longOutput',
    ]);
    if (Object.keys(value).some(key => !allowed.has(key))) {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid usage price field.');
    }
    for (const field of ['input', 'cachedInput', 'output']) {
        if (!Number.isFinite(value[field]) || value[field] < 0) {
            throw new PluginError(400, 'INVALID_PREPARE_REQUEST', `Invalid usage price ${field}.`);
        }
    }
    const result = { input: value.input, cachedInput: value.cachedInput, output: value.output };
    if (value.cacheWriteInput !== undefined) {
        if (!Number.isFinite(value.cacheWriteInput) || value.cacheWriteInput < 0) {
            throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid usage price cacheWriteInput.');
        }
        result.cacheWriteInput = value.cacheWriteInput;
    }
    if (value.cacheWriteEffectiveFrom !== undefined) {
        if (result.cacheWriteInput === undefined || !isCalendarDate(value.cacheWriteEffectiveFrom)) {
            throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid usage price cacheWriteEffectiveFrom.');
        }
        result.cacheWriteEffectiveFrom = value.cacheWriteEffectiveFrom;
    }
    if (value.cacheWriteMinTokens !== undefined) {
        if (result.cacheWriteInput === undefined || !Number.isSafeInteger(value.cacheWriteMinTokens) || value.cacheWriteMinTokens <= 0) {
            throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid usage price cacheWriteMinTokens.');
        }
        result.cacheWriteMinTokens = value.cacheWriteMinTokens;
    }
    if (value.longContextThreshold !== undefined) {
        if (!Number.isSafeInteger(value.longContextThreshold) || value.longContextThreshold <= 0) {
            throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid usage price longContextThreshold.');
        }
        result.longContextThreshold = value.longContextThreshold;
        const longFields = ['longInput', 'longCachedInput', 'longOutput'];
        const suppliedLongFields = longFields.filter(field => value[field] !== undefined);
        if (suppliedLongFields.length !== 0 && suppliedLongFields.length !== longFields.length) {
            throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Long-context prices must be supplied together.');
        }
        for (const field of suppliedLongFields) {
            if (!Number.isFinite(value[field]) || value[field] < 0) {
                throw new PluginError(400, 'INVALID_PREPARE_REQUEST', `Invalid usage price ${field}.`);
            }
            result[field] = value[field];
        }
    } else if (['longInput', 'longCachedInput', 'longOutput'].some(field => value[field] !== undefined)) {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Long-context prices require longContextThreshold.');
    }
    return Object.freeze(result);
}

function validatePreparePayload(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'The prepare request body must be an object.');
    }
    if (body.protocolVersion !== PROTOCOL_VERSION) {
        throw new PluginError(409, 'PROTOCOL_MISMATCH', `Protocol version ${PROTOCOL_VERSION} is required.`);
    }
    const source = body.chat_completion_source;
    if (!['vertexai', 'makersuite'].includes(source)) {
        throw new PluginError(400, 'GOOGLE_ONLY', 'Only the Vertex AI and Google AI Studio sources are supported.');
    }
    const upstreamProxy = validateReverseProxy(body);
    let baseUrl;
    if (body.base_url !== undefined && body.base_url !== '') {
        if (!upstreamProxy) {
            baseUrl = validateReverseProxy({ reverse_proxy: body.base_url }).reverseProxy;
        }
    }
    // Official endpoints accept only canonical Google model IDs. A reverse proxy
    // or custom AI Studio base URL receives whatever Gemini-prefixed name
    // SillyTavern would send it natively.
    let model;
    if (!upstreamProxy && !baseUrl) {
        model = requireCanonicalString(body.model, 'model', /^gemini-[a-z0-9][a-z0-9._-]*$/u);
    } else if (isProxyModel(body.model)) {
        model = body.model;
    } else {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'Invalid model.');
    }
    const region = source === 'vertexai'
        ? requireCanonicalString(body.vertexai_region, 'Vertex AI region', /^(?:global|[a-z0-9][a-z0-9-]*)$/u, 63) : undefined;
    const authMode = source === 'vertexai'
        ? requireCanonicalString(body.vertexai_auth_mode, 'Vertex AI authentication mode', /^(?:express|full)$/u, 16) : undefined;
    const tier = requireCanonicalString(body.tier, 'PayGo tier', /^(?:standard|flex|priority)$/u, 16);

    if (typeof body.stream !== 'boolean' || typeof body.paygoOnly !== 'boolean') {
        throw new PluginError(400, 'INVALID_PREPARE_REQUEST', 'stream and paygoOnly must be booleans.');
    }
    if (source === 'makersuite' && (tier === 'priority' || body.paygoOnly)) {
        throw new PluginError(400, 'AI_STUDIO_TIER_UNSUPPORTED', 'Google AI Studio supports Standard and Flex without Vertex PayGo-only in this plugin.');
    }
    if (source === 'vertexai' && tier === 'flex' && region !== 'global') {
        throw new PluginError(409, 'GLOBAL_REGION_REQUIRED', 'Flex requires the global Vertex AI region.');
    }
    if (source === 'vertexai' && tier === 'priority' && !isVertexPriorityRegion(region)) {
        throw new PluginError(409, 'GLOBAL_REGION_REQUIRED', 'Priority requires the global, us, or eu Vertex AI region.');
    }
    let expressProjectId;
    if (source === 'vertexai' && body.vertexai_express_project_id !== undefined && body.vertexai_express_project_id !== '') {
        expressProjectId = requireCanonicalString(
            body.vertexai_express_project_id,
            'Vertex AI Express project ID',
            /^[a-z0-9][a-z0-9-]*$/u,
            63,
        );
    }

    let secretId;
    if (body.secret_id !== undefined && body.secret_id !== null && body.secret_id !== '') {
        secretId = requireCanonicalString(body.secret_id, 'secret ID', /^[A-Za-z0-9_-]+$/u, 128);
    }
    if (source === 'vertexai' && !upstreamProxy && !baseUrl && !secretId && isVertexMultiRegion(region) && authMode !== 'full') {
        throw new PluginError(
            400,
            'VERTEX_MULTI_REGION_REQUIRES_FULL_AUTH',
            `Vertex AI multi-region "${region}" requires Full service-account authentication.`,
            { details: { authMode: 'express', region } },
        );
    }

    const usageChatId = body.usageChatId === undefined || body.usageChatId === null || body.usageChatId === ''
        ? undefined : validateChatId(body.usageChatId);
    const usageOrigin = validateUsageOrigin(body.usageOrigin);
    const usagePrice = validateUsagePrice(body.usagePrice);
    const cacheControl = validateCacheControl(body.cacheControl);

    return Object.freeze({
        protocolVersion: PROTOCOL_VERSION,
        source,
        ...(upstreamProxy || {}),
        ...(baseUrl ? { baseUrl } : {}),
        model,
        region,
        authMode,
        stream: body.stream,
        tier,
        paygoOnly: body.paygoOnly,
        cacheControl,
        expressProjectId,
        secretId,
        usageChatId,
        ...(usageOrigin ? { usageOrigin } : {}),
        usagePrice,
    });
}

module.exports = {
    AUTH_MODES,
    CACHE_CONTROLS,
    COMPATIBLE_ST_RANGE,
    PLUGIN_ID,
    PLUGIN_VERSION,
    PROTOCOL_VERSION,
    TIERS,
    UNASSIGNED_CREDENTIAL_ID,
    USAGE_ORIGINS,
    USAGE_SCOPES,
    validateCacheControl,
    validateChatId,
    validateCredentialId,
    validatePreparePayload,
    validateUsageIds,
    validateUsageOrigin,
    validateUsagePrice,
    validateUsageRange,
    validateUsageScope,
};
