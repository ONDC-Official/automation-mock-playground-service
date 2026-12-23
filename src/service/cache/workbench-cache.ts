import MockRunner from '@ondc/automation-mock-runner';
import jsonpath from 'jsonpath';
import { z } from 'zod';
import { ICacheService } from '../../cache/cache-interface';
import {
    GcrSessionCacheSchema,
    GcrState,
    GcrStateSchema,
    SessionCacheSchema,
    SubscriberCache,
    SubscriberCacheSchema,
    TransactionCacheSchema,
} from '../../types/cache-types';
import {
    MockFlowStatusCache,
    MockFlowStatusCacheSchema,
    MockSessionCache,
    MockSessionCacheSchema,
    MockStatusCode,
    SaveDataConfig,
} from '../../types/mock-service-types';
import logger from '../../utils/logger';

const createTransactionalCache = (cache: ICacheService) => {
    const generateTransactionKey = (
        transactionID: string,
        subscriberURL: string
    ): string => {
        return `${transactionID.trim()}::${subscriberURL.trim()}`;
    };

    const getTransactionData = async (
        transactionID: string,
        subscriberURL: string
    ) => {
        const key = generateTransactionKey(transactionID, subscriberURL);
        const value = await cache.get(key, TransactionCacheSchema);
        if (value == null) {
            throw new Error(
                `No transaction data found for transaction ID: ${transactionID} and subscriber URL: ${subscriberURL}`
            );
        }
        return value;
    };

    return {
        getTransactionData,
    };
};

// How long the backend keeps a session and its GCR state.
const SESSION_TTL_SECONDS = 3600 * 24 * 4;

const createNpSessionalCache = (cache: ICacheService) => {
    const getSessionData = async (sessionID: string) => {
        const data = await cache.get(sessionID, SessionCacheSchema);
        if (!data) {
            throw new Error(
                `No session data found for session ID: ${sessionID}`
            );
        }
        return data;
    };
    const updateSessionWithFormSubmission = async (
        sessionID: string,
        transactionID: string,
        submissionID: string,
        formID: string
    ) => {
        const formKey = `${transactionID}_${formID}`;
        const sessionData = await getSessionData(sessionID);
        if (!sessionData.formSubmissions) {
            sessionData.formSubmissions = {};
        }
        sessionData.formSubmissions[formKey] = {
            submission_id: submissionID,
            timestamp: new Date().toISOString(),
            form_id: formID,
            formUrl: formID,
            submitted: true,
        };
        await cache.set(sessionID, sessionData, SessionCacheSchema);
        logger.info(
            `Updated session data with form submission for session ID: ${sessionID}, transaction ID: ${transactionID}, form ID: ${formID}`,
            { sessionData }
        );
    };

    // GCR compliance sessions: the backend keeps their state under its own key,
    // because the session itself is rewritten while flows run.
    const getGcrSessionData = async (sessionID: string) => {
        const data = await cache.get(
            `GCR_SESSION_${sessionID}`,
            GcrSessionCacheSchema
        );
        return data ?? undefined;
    };

    const getGcrState = async (sessionID: string) => {
        const data = await cache.get(
            `GCR_SESSION_${sessionID}`,
            GcrStateSchema
        );
        return data ?? undefined;
    };

    const saveGcrState = async (sessionID: string, state: GcrState) => {
        await cache.set(
            `GCR_SESSION_${sessionID}`,
            state,
            GcrStateSchema,
            SESSION_TTL_SECONDS
        );
    };

    // The pull URL is the same for every seller app: the backend maps the
    // signer, the domain and the version to the seller app's newest session. A
    // pull without a version (or from before versions were keyed) falls back to
    // the domain's newest session.
    const getGcrPullSessionId = async (
        subscriberId: string,
        domain: string,
        version?: string
    ) => {
        const base = `GCR_PULL_NP_${subscriberId.toLowerCase()}|${domain}`;
        for (const key of version ? [`${base}|${version}`, base] : [base]) {
            const sessionId = await cache.get(key, z.string());
            if (sessionId) return sessionId;
        }
        return undefined;
    };

    // The flow the page shows as running (the backend sets it for its own starts).
    const setActiveFlow = async (sessionID: string, flowId: string) => {
        const sessionData = await getSessionData(sessionID);
        await cache.set(
            sessionID,
            { ...sessionData, activeFlow: flowId },
            SessionCacheSchema,
            SESSION_TTL_SECONDS
        );
    };

    return {
        getSessionData,
        getGcrSessionData,
        getGcrState,
        saveGcrState,
        getGcrPullSessionId,
        setActiveFlow,
        updateSessionWithFormSubmission,
    };
};

/**
 * cache used in mock service for saving mock related data
 * @param cache ICacheService instance to be used for caching mock session data
 * @returns functions to get, save and overwrite mock session data, and to add form data and form submission id to the session data
 */
const createTxnBusinessCache = (cache: ICacheService) => {
    const createMockSessionKey = (
        transactionID: string,
        subscriberURL: string
    ) => {
        return `MOCK_DATA::${transactionID.trim()}::${subscriberURL.trim()}`;
    };

    const getMockSessionData = async (
        transactionID: string,
        subscriberURL: string,
        sessionId: string
    ) => {
        const key = createMockSessionKey(transactionID, subscriberURL);
        logger.debug('Fetching mock session data with key', { key });
        if ((await cache.exists(key)) === false) {
            logger.debug(
                'No existing mock session data found, creating new entry',
                { key }
            );
            const data = {
                transactionId: [transactionID],
                transaction_id: transactionID,
                subscriberUrl: subscriberURL,
                sessionId: sessionId,
                mockBaseUrl: process.env.BASE_URL || null,
            };
            return data as MockSessionCache;
        }
        const data = await cache.get(key, MockSessionCacheSchema);
        logger.debug('Fetched mock session data', { key });
        if (!data) {
            throw new Error(
                `No mock session data found for transaction ID: ${transactionID}`
            );
        }
        return data;
    };

    const getUpdatedData = async (
        saveDataConfig: SaveDataConfig['save-data'],
        payload: unknown,
        existingData: unknown
    ) => {
        const data = existingData as Record<string, unknown>;
        saveDataConfig.latestMessage_id = '$.context.message_id';
        saveDataConfig.bapUri = '$.context.bap_uri';
        saveDataConfig.bppUri = '$.context.bpp_uri';
        saveDataConfig.bppId = '$.context.bpp_id';
        saveDataConfig.bapId = '$.context.bap_id';
        for (const key in saveDataConfig) {
            try {
                const path = saveDataConfig[key as keyof typeof saveDataConfig];
                const appendMode = key.startsWith('APPEND#');
                const evalMode = path.startsWith('EVAL#');
                const actualKey = key.split('#').pop() as string;
                const actualPath = evalMode ? path.split('#')[1] : path;
                const result = evalMode
                    ? (await MockRunner.runGetSave(payload, actualPath)).result
                    : jsonpath.query(payload, actualPath);
                if (appendMode) {
                    const currentData = (data[actualKey] as unknown[]) || [];
                    data[actualKey] = [...currentData, ...result];
                } else {
                    data[actualKey] = result;
                }
            } catch (error) {
                logger.error(
                    `Error in saving data for key: ${key}`,
                    { saveDataConfig, payload, existingData },
                    error
                );
            }
        }
        return data;
    };

    const saveMockSessionData = async (
        transactionID: string,
        subscriberURL: string,
        ondcPayload: unknown,
        saveDataConfig: SaveDataConfig,
        sessionId: string
    ) => {
        const currentData = await getMockSessionData(
            transactionID,
            subscriberURL,
            sessionId
        );
        const updatedData = await getUpdatedData(
            saveDataConfig['save-data'],
            ondcPayload,
            currentData
        );
        const key = createMockSessionKey(transactionID, subscriberURL);
        return cache.set(key, updatedData, MockSessionCacheSchema);
    };

    const overwriteMockSessionData = async (
        transactionID: string,
        subscriberURL: string,
        data: unknown
    ) => {
        const key = createMockSessionKey(transactionID, subscriberURL);
        return cache.set(key, data, MockSessionCacheSchema);
    };

    const addFormData = async (
        transactionID: string,
        subscriberURL: string,
        sessionId: string,
        formID: string,
        formData: Record<string, unknown>
    ) => {
        const sessionKey = createMockSessionKey(transactionID, subscriberURL);
        const sessionData = await getMockSessionData(
            transactionID,
            subscriberURL,
            sessionId
        );
        sessionData.formData = sessionData.formData || {};
        (sessionData.formData as Record<string, unknown>)[formID] = formData;
        await cache.set(sessionKey, sessionData, MockSessionCacheSchema);
    };

    const addFormSubmissionId = async (
        transactionID: string,
        subscriberURL: string,
        sessionId: string,
        formId: string,
        submissionId: string
    ) => {
        const sessionKey = createMockSessionKey(transactionID, subscriberURL);
        const sessionData = await getMockSessionData(
            transactionID,
            subscriberURL,
            sessionId
        );
        sessionData[formId] = submissionId;
        await cache.set(sessionKey, sessionData, MockSessionCacheSchema);
    };

    return {
        getMockSessionData,
        saveMockSessionData,
        overwriteMockSessionData,
        addFormData,
        addFormSubmissionId,
    };
};

const flowStatusCache = (cache: ICacheService) => {
    const createFlowStatusCacheKey = (
        transactionId: string,
        subscriberUrl: string
    ): string => {
        return `FLOW_STATUS_${transactionId}::${subscriberUrl}`;
    };

    const createExtraFlowStatusCacheKey = (
        transactionId: string,
        subscriberUrl: string,
        extraStepKey: string
    ): string => {
        return `EXTRA_FLOW_STATUS_${transactionId}::${subscriberUrl}::${extraStepKey}`;
    };

    const getFlowStatus = async (
        transactionId: string,
        subscriberUrl: string,
        loggingMeta: unknown
    ): Promise<MockFlowStatusCache> => {
        try {
            const key = createFlowStatusCacheKey(transactionId, subscriberUrl);
            const cached = await cache.get(key, MockFlowStatusCacheSchema);
            if (cached) {
                return cached;
            }
            logger.info("Returning 'AVAILABLE' status", loggingMeta);
            return { status: 'AVAILABLE' };
        } catch (error) {
            logger.error(
                'Error in getting flow status [fallback = AVAILABLE]',
                loggingMeta,
                error
            );
            return { status: 'AVAILABLE' };
        }
    };

    const setFlowStatus = async (
        transactionId: string,
        subscriberUrl: string,
        flowStatus: MockStatusCode
    ): Promise<void> => {
        try {
            const key = createFlowStatusCacheKey(transactionId, subscriberUrl);

            await cache.set(
                key,
                { status: flowStatus },
                MockFlowStatusCacheSchema,
                60 * 60 * 5
            );
        } catch (error) {
            logger.error('Error in setting flow status', error);
        }
    };

    const deleteFlowStatus = async (
        transactionId?: string,
        subscriberUrl?: string
    ): Promise<void> => {
        if (!transactionId || !subscriberUrl) return;

        try {
            const key = createFlowStatusCacheKey(transactionId, subscriberUrl);

            await cache.delete(key);
        } catch (error) {
            logger.error('Error in deleting flow status', error);
        }
    };

    const getExtraFlowStatus = async (
        transactionId: string,
        subscriberUrl: string,
        extraStepKey: string,
        loggingMeta: unknown
    ): Promise<MockFlowStatusCache> => {
        try {
            const key = createExtraFlowStatusCacheKey(
                transactionId,
                subscriberUrl,
                extraStepKey
            );
            const cached = await cache.get(key, MockFlowStatusCacheSchema);
            if (cached) {
                return cached;
            }
            return { status: 'AVAILABLE' };
        } catch (error) {
            logger.error(
                'Error in getting extra flow status [fallback = AVAILABLE]',
                loggingMeta,
                error
            );
            return { status: 'AVAILABLE' };
        }
    };

    const setExtraFlowStatus = async (
        transactionId: string,
        subscriberUrl: string,
        extraStepKey: string,
        flowStatus: MockStatusCode
    ): Promise<void> => {
        try {
            const key = createExtraFlowStatusCacheKey(
                transactionId,
                subscriberUrl,
                extraStepKey
            );

            await cache.set(
                key,
                { status: flowStatus },
                MockFlowStatusCacheSchema,
                60 * 60 * 5
            );
        } catch (error) {
            logger.error('Error in setting extra flow status', error);
        }
    };

    const deleteExtraFlowStatus = async (
        transactionId?: string,
        subscriberUrl?: string,
        extraStepKey?: string
    ): Promise<void> => {
        if (!transactionId || !subscriberUrl || !extraStepKey) return;

        try {
            const key = createExtraFlowStatusCacheKey(
                transactionId,
                subscriberUrl,
                extraStepKey
            );

            await cache.delete(key);
        } catch (error) {
            logger.error('Error in deleting extra flow status', error);
        }
    };

    return {
        getFlowStatus,
        setFlowStatus,
        deleteFlowStatus,
        getExtraFlowStatus,
        setExtraFlowStatus,
        deleteExtraFlowStatus,
    };
};

const subscriberCache = (cache: ICacheService) => {
    const EXPECTATION_EXPIRY = 5 * 60 * 1000; // 5 minutes

    const createExpectation = async (
        subscriberUrl: string,
        flowId: string,
        sessionId: string,
        expectedAction: string,
        loggerMeta?: unknown
    ): Promise<string> => {
        try {
            // Fetch existing session data from cache
            const existingData = await cache.get(
                subscriberUrl,
                SubscriberCacheSchema
            );

            let parsed: SubscriberCache = { activeSessions: [] };

            if (existingData) {
                parsed = existingData;
            }

            // Remove expired expectations and check for conflicts
            parsed.activeSessions = parsed.activeSessions.filter(
                expectation => {
                    const isExpired =
                        new Date(expectation.expireAt) < new Date();

                    if (isExpired) return false; // Remove expired session

                    if (expectation.sessionId === sessionId) {
                        throw new Error(
                            `Expectation already exists for sessionId: ${sessionId} and flowId: ${flowId}`
                        );
                    }

                    if (expectation.expectedAction === expectedAction) {
                        throw new Error(
                            `Expectation already exists for the action: ${expectedAction}`
                        );
                    }

                    return true; // Keep valid expectations
                }
            );

            // Add new expectation
            const expireAt = new Date(
                Date.now() + EXPECTATION_EXPIRY
            ).toISOString();

            const expectation = {
                sessionId,
                flowId,
                expectedAction,
                expireAt,
            };

            parsed.activeSessions.push(expectation);

            // Update cache with the modified session data
            await cache.set(subscriberUrl, parsed, SubscriberCacheSchema);

            logger.info(
                `Expectation created for sessionId: ${sessionId}, flowId: ${flowId}, action: ${expectedAction}`,
                loggerMeta
            );

            return 'Expectation created successfully';
        } catch (error: unknown) {
            logger.error(
                'Error in creating new action expectation',
                loggerMeta,
                error
            );
            throw new Error(
                `Failed to create expectation: ${(error as Error).message}`
            );
        }
    };

    const deleteExpectation = async (
        sessionId: string,
        subscriberUrl: string
    ): Promise<void> => {
        try {
            const subscriberData = await cache.get(
                subscriberUrl,
                SubscriberCacheSchema
            );

            if (!subscriberData) {
                throw new Error('Session not found');
            }

            logger.info(`Deleting expectation for sessionId: ${sessionId}`);

            if (subscriberData.activeSessions === undefined) {
                throw new Error('No active sessions found');
            }

            subscriberData.activeSessions =
                subscriberData.activeSessions.filter(
                    expectation => expectation.sessionId !== sessionId
                );

            await cache.set(
                subscriberUrl,
                subscriberData,
                SubscriberCacheSchema
            );
        } catch (error) {
            logger.error(
                'Error in deleting expectation',
                {
                    sessionId,
                    subscriberUrl,
                },
                error
            );
            throw new Error('Error deleting expectation');
        }
    };

    const getSubscriberData = async (
        subscriberUrl: string
    ): Promise<SubscriberCache | null> => {
        try {
            const data = await cache.get(subscriberUrl, SubscriberCacheSchema);
            return data;
        } catch (error) {
            logger.error(
                'Error in getting subscriber data',
                { subscriberUrl },
                error
            );
            return null;
        }
    };

    return {
        createExpectation,
        deleteExpectation,
        getSubscriberData,
    };
};

/**
 * FD-only keys (domain ONDC:FIS14:FD). Beckn flows never read or write them.
 *
 * - `FD_ENGINE_STATE::<transactionId>::<subscriberUrl>`: the engine's per-transaction state,
 *   stored as the engine's own serialisation (canonical JSON), so the report service can read
 *   it with `deserialiseFdState`.
 * - `FD_INBOUND::<transactionId>::<subscriberUrl>`: the latest message the NP sent per FD
 *   action, kept so a callback can be drafted `answering` its request.
 * - `FD_ENGINE_LOCK::<transactionId>::<subscriberUrl>`: held while one caller reads, changes
 *   and writes back the engine state, so concurrent writers (an NP's next request, the
 *   acknowledgement of the workbench's own send) never lose each other's update.
 */
const fdCache = (cache: ICacheService) => {
    const engineStateKey = (transactionId: string, subscriberUrl: string) =>
        `FD_ENGINE_STATE::${transactionId.trim()}::${subscriberUrl.trim()}`;
    const inboundKey = (transactionId: string, subscriberUrl: string) =>
        `FD_INBOUND::${transactionId.trim()}::${subscriberUrl.trim()}`;
    const InboundStoreSchema = z.record(z.string(), z.unknown());

    /** The stored engine state as text, or null when the transaction has none yet. */
    const getEngineState = async (
        transactionId: string,
        subscriberUrl: string
    ): Promise<string | null> => {
        const value = await cache.get(
            engineStateKey(transactionId, subscriberUrl),
            z.unknown()
        );
        if (value === null || value === undefined) return null;
        // The engine's text is JSON; the cache layer hands it back parsed.
        return typeof value === 'string' ? value : JSON.stringify(value);
    };

    /**
     * Stores the engine's serialised state. The text is JSON, so it is stored as that JSON
     * (not as a quoted string): the raw Redis value is the engine's serialisation.
     */
    const setEngineState = async (
        transactionId: string,
        subscriberUrl: string,
        serialised: string,
        ttlSeconds: number
    ): Promise<void> => {
        let value: unknown;
        try {
            value = JSON.parse(serialised);
        } catch {
            value = serialised;
        }
        await cache.set(
            engineStateKey(transactionId, subscriberUrl),
            value,
            z.unknown(),
            ttlSeconds
        );
    };

    // FLOWGEN: read-only accessor added for fd/engine.ts sessionFixtures.
    /** An FD session's engine fixtures (`FDGEN::fixtures::<sha256>`, written by ui-backend). */
    const getFixtures = async (key: string): Promise<unknown | null> =>
        (await cache.get(key, z.unknown())) ?? null;

    const getInbound = async (
        transactionId: string,
        subscriberUrl: string,
        action: string
    ): Promise<unknown | undefined> => {
        const store = await cache.get(
            inboundKey(transactionId, subscriberUrl),
            InboundStoreSchema
        );
        return store?.[action];
    };

    const setInbound = async (
        transactionId: string,
        subscriberUrl: string,
        action: string,
        inbound: unknown,
        ttlSeconds: number
    ): Promise<void> => {
        const key = inboundKey(transactionId, subscriberUrl);
        const store = (await cache.get(key, InboundStoreSchema)) ?? {};
        store[action] = inbound;
        await cache.set(key, store, InboundStoreSchema, ttlSeconds);
    };

    // The exact text of each FD message the workbench sent, by message_id. A replay must be
    // byte-identical (the API service compares body digests), and the engine keeps bodies in
    // canonical (key-sorted) JSON, so the text is kept as sent.
    const sentRawKey = (
        transactionId: string,
        subscriberUrl: string,
        messageId: string
    ) =>
        `FD_SENT_RAW::${transactionId.trim()}::${subscriberUrl.trim()}::${messageId.trim()}`;

    const getSentRaw = async (
        transactionId: string,
        subscriberUrl: string,
        messageId: string
    ): Promise<string | null> =>
        cache.get(
            sentRawKey(transactionId, subscriberUrl, messageId),
            z.string()
        );

    const setSentRaw = async (
        transactionId: string,
        subscriberUrl: string,
        messageId: string,
        raw: string,
        ttlSeconds: number
    ): Promise<void> =>
        cache.set(
            sentRawKey(transactionId, subscriberUrl, messageId),
            raw,
            z.string(),
            ttlSeconds
        );

    /**
     * The path parameters of an NP's request, as fd-gate (np mode) left them under
     * `FD_PATH_PARAMS::<domain>::<transaction_id>::<message_id>`: an asynchronous request reaches
     * the playground with its body alone, without `X-Pwb-Fd-Path-Params`.
     */
    const getPathParams = async (
        domain: string,
        transactionId: string,
        messageId: string
    ): Promise<Record<string, string> | null> =>
        cache.get(
            `FD_PATH_PARAMS::${domain}::${transactionId.trim()}::${messageId.trim()}`,
            z.record(z.string(), z.string())
        );

    const lockKey = (transactionId: string, subscriberUrl: string) =>
        `FD_ENGINE_LOCK::${transactionId.trim()}::${subscriberUrl.trim()}`;

    /**
     * Tries once to take the engine-state lock with `token`. True when taken, or when the cache
     * cannot lock at all (no `setIfAbsent`: a single in-process test cache).
     */
    const tryLockEngineState = async (
        transactionId: string,
        subscriberUrl: string,
        token: string,
        ttlMs: number
    ): Promise<boolean> => {
        if (!cache.setIfAbsent) return true;
        return cache.setIfAbsent(
            lockKey(transactionId, subscriberUrl),
            token,
            ttlMs
        );
    };

    /** Releases the lock if `token` still holds it (an expired lock is someone else's). */
    const unlockEngineState = async (
        transactionId: string,
        subscriberUrl: string,
        token: string
    ): Promise<void> => {
        if (!cache.deleteIfValue) return;
        await cache.deleteIfValue(lockKey(transactionId, subscriberUrl), token);
    };

    return {
        getEngineState,
        getFixtures,
        setEngineState,
        getInbound,
        setInbound,
        getSentRaw,
        setSentRaw,
        getPathParams,
        tryLockEngineState,
        unlockEngineState,
    };
};

export type FlowStatusCacheService = ReturnType<typeof flowStatusCache>;
export type SubscriberCacheService = ReturnType<typeof subscriberCache>;
export type FdCacheService = ReturnType<typeof fdCache>;

export const WorkbenchCacheService = (cache: ICacheService) => {
    const transactionalCache = createTransactionalCache(cache);
    const sessionalCache = createNpSessionalCache(cache);
    const txnBusinessCache = createTxnBusinessCache(cache);
    const flowStatusCacheService = flowStatusCache(cache);
    const subscriberCacheService = subscriberCache(cache);
    const fdCacheService = fdCache(cache);
    return {
        TransactionalCacheService: () => transactionalCache,
        NpSessionalCacheService: () => sessionalCache,
        TxnBusinessCacheService: () => txnBusinessCache,
        FlowStatusCacheService: () => flowStatusCacheService,
        SubscriberCacheService: () => subscriberCacheService,
        FdCacheService: () => fdCacheService,
    };
};

export type WorkbenchCacheServiceType = ReturnType<
    typeof WorkbenchCacheService
>;
