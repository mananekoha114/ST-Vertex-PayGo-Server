'use strict';

const { PluginError, sendExpressError } = require('./errors.cjs');
const {
    validateChatId,
    validateCredentialId,
    validateUsageIds,
    validateUsageRange,
    validateUsageScope,
} = require('./protocol.cjs');

function createUsageHandler({ usageStore }) {
    return function usageHandler(request, response) {
        try {
            if (!request.user?.directories?.root) {
                throw new PluginError(401, 'AUTHENTICATED_USER_REQUIRED', 'An authenticated SillyTavern user is required.');
            }
            const query = request.query || {};
            const scope = validateUsageScope(query.scope);
            response.set?.('Cache-Control', 'no-store');

            if (query.ids !== undefined) {
                if (scope !== 'chat') {
                    throw new PluginError(400, 'INVALID_USAGE_QUERY', 'ids is only supported when scope is chat.');
                }
                if (query.cursor !== undefined || query.limit !== undefined || query.from !== undefined || query.to !== undefined) {
                    throw new PluginError(400, 'INVALID_USAGE_PAGE', 'ids cannot be combined with cursor, limit, from, or to.');
                }
                const chatId = validateChatId(query.chatId);
                const ids = validateUsageIds(query.ids);
                const result = usageStore.getByIds(request.user, chatId, ids);
                if (!result) throw new PluginError(400, 'INVALID_USAGE_IDS', 'Invalid usage IDs.');
                return response.json({ ok: true, ...result });
            }

            const { fromMs, toMs } = validateUsageRange(query.from, query.to);

            if (scope === 'catalog') {
                const catalog = usageStore.catalog(request.user, { fromMs, toMs });
                if (!catalog) throw new PluginError(400, 'INVALID_USAGE_QUERY', 'Invalid usage catalog query.');
                return response.json({ ok: true, ...catalog });
            }

            if (scope === 'credential') {
                const credentialId = validateCredentialId(query.credentialId);
                const page = usageStore.query(request.user, {
                    scope: 'credential',
                    credentialId,
                    fromMs,
                    toMs,
                    cursor: query.cursor,
                    limit: query.limit,
                });
                if (!page) throw new PluginError(400, 'INVALID_USAGE_PAGE', 'Invalid usage page cursor or limit.');
                return response.json({ ok: true, ...page });
            }

            const chatId = validateChatId(query.chatId);
            const page = (fromMs === undefined && toMs === undefined)
                ? usageStore.list(request.user, chatId, {
                    cursor: query.cursor,
                    limit: query.limit,
                })
                : usageStore.query(request.user, {
                    scope: 'chat',
                    chatId,
                    fromMs,
                    toMs,
                    cursor: query.cursor,
                    limit: query.limit,
                });
            if (!page) throw new PluginError(400, 'INVALID_USAGE_PAGE', 'Invalid usage page cursor or limit.');
            return response.json({ ok: true, ...page });
        } catch (error) {
            return sendExpressError(response, error);
        }
    };
}

module.exports = { createUsageHandler };
