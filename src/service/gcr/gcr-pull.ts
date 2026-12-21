import { randomUUID } from 'crypto';
import { IQueueService } from '../../queue/IQueueService';
import { GcrPull } from '../../types/cache-types';
import { fetchFlow } from '../../utils/flow-utils';
import logger from '../../utils/logger';
import { WorkbenchCacheServiceType } from '../cache/workbench-cache';
import { actOnFlowService } from '../flows/process-flow';

/**
 * On-demand pull (GCR test case S3): the seller app asks the GCR to pull its
 * catalogue by calling POST mgmt/api/v1/catalog/pull, signed like a Beckn call.
 * It is not a Beckn action: ONIX checks its signature against the registry, as
 * for any call, and proxies it here. A valid request starts the case's flow,
 * which sends the search.
 */

/** A rejected pull request: the status and body the seller app gets back. */
export class GcrPullError extends Error {
    constructor(
        public status: number,
        message: string,
        public code?: string
    ) {
        super(message);
        this.name = 'GcrPullError';
    }
}

const headerField = (header: string, name: string) =>
    new RegExp(`${name}="([^"]*)"`).exec(header)?.[1];

export interface PullSigner {
    subscriberId?: string;
    ukId?: string;
    error?: string;
}

/**
 * The signer named in the Authorization header. ONIX has verified the signature
 * against the registry before forwarding the pull, but lets a request without
 * the header through, so the header is required here.
 */
export const readSigner = (header: string | undefined): PullSigner => {
    if (!header) return { error: 'Authorization header is missing' };
    const [subscriberId, ukId] = (headerField(header, 'keyId') ?? '').split(
        '|'
    );
    if (!subscriberId || !ukId) {
        return {
            subscriberId: subscriberId || undefined,
            error: 'Authorization header needs a keyId of subscriber_id|unique_key_id|algorithm',
        };
    }
    return { subscriberId, ukId };
};

const CITY = /^(std:\d{2,5}|\*)$/;

/** What is wrong with the body of a pull request for this domain, if anything. */
export const pullBodyErrors = (body: unknown, domain: string): string[] => {
    const errors: string[] = [];
    const { city, domain: bodyDomain } = (body ?? {}) as Record<
        string,
        unknown
    >;
    if (!Array.isArray(city) || city.length === 0) {
        errors.push('city must be a non-empty array of city codes');
    } else if (!city.every(c => typeof c === 'string' && CITY.test(c))) {
        errors.push('every city must be a code like std:080');
    }
    if (bodyDomain !== domain) {
        errors.push(`domain must be ${domain}`);
    }
    return errors;
};

export interface PullRequestInput {
    authorization?: string;
    body: unknown;
    /** The version in the URL the pull was sent to (/<domain>/<version>/gcr/pull). */
    version?: string;
}

export type StartFlow = (
    sessionId: string,
    flowId: string,
    transactionId: string,
    inputs: unknown
) => Promise<unknown>;

/** Starts a flow the way POST /flows/new does. */
export const flowStarter =
    (
        workbenchCache: WorkbenchCacheServiceType,
        queueService: IQueueService
    ): StartFlow =>
    async (sessionId, flowId, transactionId, inputs) => {
        const sessionData = await workbenchCache
            .NpSessionalCacheService()
            .getSessionData(sessionId);
        return actOnFlowService(
            {
                flow: fetchFlow(sessionData, flowId),
                flowId,
                transactionId,
                sessionId,
                subscriberUrl: sessionData.subscriberUrl,
                apiSessionCache: sessionData,
                domain: sessionData.domain,
                version: sessionData.version,
                inputs,
                transactionData: {
                    latestAction: '',
                    latestTimestamp: '',
                    type: 'manual',
                    subscriberType: sessionData.npType,
                    flowId,
                    sessionId,
                    messageIds: [],
                    apiList: [],
                },
            },
            workbenchCache,
            queueService
        );
    };

export const createGcrPullService = (
    workbenchCache: WorkbenchCacheServiceType,
    startFlow: StartFlow
) => {
    const sessions = () => workbenchCache.NpSessionalCacheService();

    const acceptPull = async (
        sessionId: string,
        signature: PullSigner,
        body: unknown
    ) => {
        const gcr = await sessions().getGcrState(sessionId);
        const pullCase = gcr?.cases.find(c => c.trigger === 'NP_PULL');
        if (!gcr || !pullCase) {
            throw new GcrPullError(
                404,
                'This session has no on-demand pull case'
            );
        }
        const session = await sessions().getSessionData(sessionId);

        const errors = [
            ...(signature.error ? [signature.error] : []),
            ...pullBodyErrors(body, session.domain),
        ];
        const transactionId = randomUUID();
        const pull: GcrPull = {
            receivedAt: new Date().toISOString(),
            subscriberId: signature.subscriberId,
            ukId: signature.ukId,
            signatureValid: !signature.error,
            body: body ?? null,
            errors,
            ...(errors.length
                ? {}
                : { flowId: pullCase.flowId, transactionId }),
        };

        // A rejected request, for its signer or its body, must not replace the
        // evidence of a pull that was accepted: S3 is evaluated on that one.
        if (!(errors.length && gcr.pull?.transactionId)) {
            await sessions().saveGcrState(sessionId, { ...gcr, pull });
        }

        if (errors.length) {
            logger.info('GCR pull request rejected', { sessionId, errors });
            throw new GcrPullError(
                signature.error ? 401 : 400,
                errors.join('; '),
                signature.error ? 'INVALID_SIGNATURE' : 'INVALID_PULL_REQUEST'
            );
        }

        // Marked active before the flow starts: the API service writes the flow's
        // transaction into the session once the search goes out.
        await sessions().setActiveFlow(sessionId, pullCase.flowId);
        try {
            const cities = (body as { city: string[] }).city;
            await startFlow(sessionId, pullCase.flowId, transactionId, {
                city_code: cities[0],
            });
        } catch (e) {
            logger.error(
                'GCR pull: could not start the flow',
                { sessionId },
                e
            );
            throw new GcrPullError(
                409,
                'The pull request is valid but the case could not be started. Clear the case on the page and call again.',
                'CASE_NOT_STARTED'
            );
        }
        logger.info('GCR pull request accepted', { sessionId, transactionId });
        return {
            message: { ack: { status: 'ACK' } },
            transaction_id: transactionId,
        };
    };

    /** A seller app's request: the signer and the domain pick the session. */
    const handlePull = async (input: PullRequestInput) => {
        const signature = readSigner(input.authorization);
        const signer = signature.subscriberId;
        if (!signer) {
            throw new GcrPullError(
                401,
                'Authorization header with a keyId is required',
                'INVALID_SIGNATURE'
            );
        }
        const domain = (input.body as { domain?: unknown } | null)?.domain;
        const sessionId =
            typeof domain === 'string'
                ? await sessions().getGcrPullSessionId(
                      signer,
                      domain,
                      input.version
                  )
                : undefined;
        if (!sessionId) {
            throw new GcrPullError(
                404,
                `No open GCR compliance session for seller app ${signer} and domain ${typeof domain === 'string' && domain ? domain : '(none)'}. Create one on the GCR Compliance page with this subscriber ID.`,
                'NO_GCR_SESSION'
            );
        }
        return acceptPull(sessionId, signature, input.body);
    };

    /**
     * Testing sessions have no seller app to call the pull URL, so the page
     * asks for the request. It comes from the workbench itself, not through
     * ONIX, so it names its signer directly and goes through the same checks.
     */
    const sendTestPull = async (sessionId: string, subscriberId: string) => {
        const gcr = await sessions().getGcrState(sessionId);
        if (!gcr?.testingPartner) {
            throw new GcrPullError(
                403,
                'Only a testing session can send its own pull request'
            );
        }
        const session = await sessions().getSessionData(sessionId);
        return acceptPull(
            sessionId,
            { subscriberId, ukId: 'test-pull' },
            { city: ['std:080'], domain: session.domain }
        );
    };

    return { handlePull, sendTestPull };
};

export type GcrPullService = ReturnType<typeof createGcrPullService>;
