'use strict';

const { StringDecoder } = require('node:string_decoder');

const COUNT_FIELDS = Object.freeze([
    'promptTokenCount', 'cachedContentTokenCount', 'cacheWriteTokenCount', 'candidatesTokenCount',
    'thoughtsTokenCount', 'toolUsePromptTokenCount', 'totalTokenCount',
]);
const CACHE_WRITE_ALIAS_FIELDS = Object.freeze([
    'cacheWriteTokenCount',
    'cachedContentWriteTokenCount',
    'cacheCreationTokenCount',
    'cacheCreationInputTokenCount',
    'cache_write_token_count',
    'cache_creation_input_tokens',
]);
const DETAIL_FIELDS = Object.freeze([
    'promptTokensDetails', 'cacheTokensDetails', 'candidatesTokensDetails', 'toolUsePromptTokensDetails',
]);

function sanitizeDetails(value) {
    if (!Array.isArray(value)) return undefined;
    const result = [];
    for (const item of value.slice(0, 32)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const clean = {};
        if (typeof item.modality === 'string' && item.modality.length <= 64) clean.modality = item.modality;
        if (Number.isSafeInteger(item.tokenCount) && item.tokenCount >= 0) clean.tokenCount = item.tokenCount;
        if (Object.keys(clean).length) result.push(clean);
    }
    return result.length ? result : undefined;
}

function sanitizeUsage(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const usage = {};
    for (const field of COUNT_FIELDS) {
        if (Number.isSafeInteger(value[field]) && value[field] >= 0) usage[field] = value[field];
    }
    if (usage.cacheWriteTokenCount === undefined) {
        for (const alias of CACHE_WRITE_ALIAS_FIELDS) {
            if (Number.isSafeInteger(value[alias]) && value[alias] >= 0) {
                usage.cacheWriteTokenCount = value[alias];
                break;
            }
        }
    }
    for (const field of DETAIL_FIELDS) {
        const details = sanitizeDetails(value[field]);
        if (details) usage[field] = details;
    }
    if (typeof value.trafficType === 'string' && value.trafficType.length <= 64) usage.trafficType = value.trafficType;
    return Object.keys(usage).length ? usage : null;
}

function usageFromJson(value) {
    if (Array.isArray(value)) {
        let latest = null;
        for (const item of value) latest = usageFromJson(item) || latest;
        return latest;
    }
    return sanitizeUsage(value?.usageMetadata);
}

function nonNegativeInt(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function normalizeOpenAIUsage(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const prompt = nonNegativeInt(value.prompt_tokens);
    const completion = nonNegativeInt(value.completion_tokens);
    const total = nonNegativeInt(value.total_tokens);
    const cached = nonNegativeInt(value.prompt_tokens_details?.cached_tokens);
    const cacheWrite = nonNegativeInt(value.prompt_tokens_details?.cache_write_tokens)
        ?? nonNegativeInt(value.prompt_tokens_details?.cache_creation_tokens)
        ?? nonNegativeInt(value.prompt_tokens_details?.cache_creation_input_tokens)
        ?? nonNegativeInt(value.cache_creation_input_tokens);
    const thoughts = nonNegativeInt(value.completion_tokens_details?.reasoning_tokens);
    const usage = {};
    if (prompt !== undefined) usage.promptTokenCount = prompt;
    if (cached !== undefined) usage.cachedContentTokenCount = cached;
    if (cacheWrite !== undefined) usage.cacheWriteTokenCount = cacheWrite;
    if (completion !== undefined) usage.candidatesTokenCount = Math.max(0, completion - (thoughts ?? 0));
    if (thoughts !== undefined) usage.thoughtsTokenCount = thoughts;
    if (total !== undefined) usage.totalTokenCount = total;
    return Object.keys(usage).length ? usage : null;
}

function openaiUsageFromJson(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return normalizeOpenAIUsage(value.usage);
}

class TopLevelUsageScanner {
    constructor(limit, { fieldName = 'usageMetadata', parse = sanitizeUsage } = {}) {
        this.limit = limit;
        this.fieldName = fieldName;
        this.parse = parse;
        this.depth = 0;
        this.inString = false;
        this.escape = false;
        this.expectKey = false;
        this.readingKey = false;
        this.key = '';
        this.pendingKey = null;
        this.awaitingUsage = false;
        this.capture = null;
        this.captureDepth = 0;
        this.captureInString = false;
        this.captureEscape = false;
        this.usage = null;
        this.limitExceeded = false;
    }

    write(text) {
        for (const character of text) this.#character(character);
    }

    #character(character) {
        if (this.capture !== null) {
            if (this.capture.length < this.limit) this.capture += character;
            else this.limitExceeded = true;
            if (this.captureInString) {
                if (this.captureEscape) this.captureEscape = false;
                else if (character === '\\') this.captureEscape = true;
                else if (character === '"') this.captureInString = false;
            } else if (character === '"') this.captureInString = true;
            else if (character === '{') this.captureDepth += 1;
            else if (character === '}' && --this.captureDepth === 0) {
                if (!this.limitExceeded) {
                    try { this.usage = this.parse(JSON.parse(this.capture)) || this.usage; } catch { /* Ignore malformed metadata. */ }
                }
                this.capture = null;
            }
        }

        if (this.inString) {
            if (this.escape) this.escape = false;
            else if (character === '\\') this.escape = true;
            else if (character === '"') {
                this.inString = false;
                if (this.readingKey) {
                    this.pendingKey = this.key;
                    this.readingKey = false;
                    this.expectKey = false;
                }
            } else if (this.readingKey && this.key.length < 64) this.key += character;
            return;
        }
        if (this.depth === 1 && this.awaitingUsage && character !== '{' && !/\s/u.test(character)) {
            this.awaitingUsage = false;
        }
        if (character === '"') {
            this.inString = true;
            if (this.depth === 1 && this.expectKey) {
                this.readingKey = true;
                this.key = '';
            }
            return;
        }
        if (character === '{') {
            this.depth += 1;
            if (this.depth === 1) this.expectKey = true;
            if (this.awaitingUsage && this.depth === 2) {
                this.capture = '{';
                this.captureDepth = 1;
                this.captureInString = false;
                this.captureEscape = false;
                this.limitExceeded = false;
                this.awaitingUsage = false;
            }
            return;
        }
        if (character === '}') {
            this.depth = Math.max(0, this.depth - 1);
            return;
        }
        if (this.depth === 1 && character === ':' && this.pendingKey) {
            this.awaitingUsage = this.pendingKey === this.fieldName;
            this.pendingKey = null;
            return;
        }
        if (this.depth === 1 && character === ',') {
            this.expectKey = true;
            this.pendingKey = null;
            this.awaitingUsage = false;
        }
    }
}

class UsageCapture {
    constructor({ stream, maxBufferBytes = 256 * 1024 } = {}) {
        this.stream = stream;
        this.maxBufferBytes = maxBufferBytes;
        this.buffer = '';
        this.decoder = new StringDecoder('utf8');
        this.usage = null;
        this.limitExceeded = false;
        this.droppingEvent = false;
        this.scanner = stream ? null : new TopLevelUsageScanner(maxBufferBytes);
    }

    #merge(usage) {
        if (usage) {
            this.usage = { ...(this.usage || {}), ...usage };
            this.limitExceeded = false;
        }
    }

    #event(event) {
        const data = event.split(/\r?\n/u).filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') return;
        try { this.#merge(usageFromJson(JSON.parse(data))); } catch { /* Observation cannot break forwarding. */ }
    }

    #streamText(text) {
        this.buffer += text;
        for (;;) {
            const match = /\r?\n\r?\n/u.exec(this.buffer);
            if (!match) break;
            const event = this.buffer.slice(0, match.index);
            this.buffer = this.buffer.slice(match.index + match[0].length);
            if (!this.droppingEvent && Buffer.byteLength(event) <= this.maxBufferBytes) this.#event(event);
            else if (!this.droppingEvent) this.limitExceeded = true;
            this.droppingEvent = false;
        }
        if (Buffer.byteLength(this.buffer) > this.maxBufferBytes) {
            this.limitExceeded = true;
            this.droppingEvent = true;
            this.buffer = this.buffer.slice(-3);
        }
    }

    write(chunk) {
        const text = this.decoder.write(chunk);
        if (this.stream) this.#streamText(text);
        else this.scanner.write(text);
    }

    finish() {
        const tail = this.decoder.end();
        if (this.stream) {
            this.#streamText(tail);
            if (this.buffer && !this.droppingEvent) this.#event(this.buffer);
        } else {
            this.scanner.write(tail);
            this.#merge(this.scanner.usage);
            this.limitExceeded ||= this.scanner.limitExceeded;
        }
        this.buffer = '';
        if (!this.usage) return null;
        const usage = { ...this.usage };
        for (const field of ['cachedContentTokenCount', 'thoughtsTokenCount', 'toolUsePromptTokenCount']) {
            if (usage[field] === undefined) usage[field] = 0;
        }
        return usage;
    }
}

class OpenAIUsageCapture {
    constructor({ stream, maxBufferBytes = 256 * 1024 } = {}) {
        this.stream = stream;
        this.maxBufferBytes = maxBufferBytes;
        this.buffer = '';
        this.decoder = new StringDecoder('utf8');
        this.usage = null;
        this.limitExceeded = false;
        this.droppingEvent = false;
        this.scanner = stream
            ? null
            : new TopLevelUsageScanner(maxBufferBytes, { fieldName: 'usage', parse: normalizeOpenAIUsage });
    }

    #merge(usage) {
        if (usage) {
            this.usage = { ...(this.usage || {}), ...usage };
            this.limitExceeded = false;
        }
    }

    #event(event) {
        const data = event.split(/\r?\n/u).filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') return;
        try { this.#merge(openaiUsageFromJson(JSON.parse(data))); } catch { /* Observation cannot break forwarding. */ }
    }

    #streamText(text) {
        this.buffer += text;
        for (;;) {
            const match = /\r?\n\r?\n/u.exec(this.buffer);
            if (!match) break;
            const event = this.buffer.slice(0, match.index);
            this.buffer = this.buffer.slice(match.index + match[0].length);
            if (!this.droppingEvent && Buffer.byteLength(event) <= this.maxBufferBytes) this.#event(event);
            else if (!this.droppingEvent) this.limitExceeded = true;
            this.droppingEvent = false;
        }
        if (Buffer.byteLength(this.buffer) > this.maxBufferBytes) {
            this.limitExceeded = true;
            this.droppingEvent = true;
            this.buffer = this.buffer.slice(-3);
        }
    }

    write(chunk) {
        const text = this.decoder.write(chunk);
        if (this.stream) this.#streamText(text);
        else this.scanner.write(text);
    }

    finish() {
        const tail = this.decoder.end();
        if (this.stream) {
            this.#streamText(tail);
            if (this.buffer && !this.droppingEvent) this.#event(this.buffer);
        } else {
            this.scanner.write(tail);
            this.#merge(this.scanner.usage);
            this.limitExceeded ||= this.scanner.limitExceeded;
        }
        this.buffer = '';
        return this.usage ? { ...this.usage } : null;
    }
}

module.exports = {
    OpenAIUsageCapture,
    TopLevelUsageScanner,
    UsageCapture,
    normalizeOpenAIUsage,
    openaiUsageFromJson,
    sanitizeUsage,
    usageFromJson,
};
