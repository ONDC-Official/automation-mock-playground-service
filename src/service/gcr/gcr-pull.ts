import { randomUUID } from 'crypto';
import { IQueueService } from '../../queue/IQueueService';
import { httpValidationError } from '../../errors/custom-errors';
import { SessionCache } from '../../types/cache-types';
import { Flow, FormConfigType, GcrPull } from '../../types/flow-types';
import { fetchFlow } from '../../utils/flow-utils';
import logger from '../../utils/logger';
import { WorkbenchCacheServiceType } from '../cache/workbench-cache';
import {
    actOnFlowService,
    ActionUponFlowResponse,
} from '../flows/process-flow';

/**
 * On-demand pull (GCR test case S3): the seller app asks the GCR to pull its
 * catalogue by calling POST mgmt/api/v1/catalog/pull, signed like a Beckn call.
 * It is not a Beckn action: ONIX checks its signature against the registry, as
 * for any call, and proxies it here.
 *
 * The case is started on the page like any other flow. Starting it asks for the seller
 * app's subscriber ID and then waits (beginPullCase); the pull sends the search.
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

/** The cities asked for: one code or a list. Without any, the GCR pulls every city. */
const pullCities = (body: unknown): unknown[] => {
    const city = (body as { city?: unknown } | null)?.city ?? '*';
    return Array.isArray(city) ? city : [city];
};

/** What is wrong with the body of a pull request for this domain, if anything. */
export const pullBodyErrors = (body: unknown, domain: string): string[] => {
    const errors: string[] = [];
    const cities = pullCities(body);
    if (
        cities.length === 0 ||
        !cities.every(c => typeof c === 'string' && CITY.test(c))
    ) {
        errors.push(
            'city must be a code like std:080, a list of codes, or "*"'
        );
    }
    if ((body as { domain?: unknown } | null)?.domain !== domain) {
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

export const isPullFlow = (flow: Flow) => flow.meta?.trigger === 'NP_PULL';

const SUBSCRIBER_ID = '^[A-Za-z0-9._:-]+$';

/** Asked for when the case is started, through the form every flow with inputs uses. */
const subscriberIdInput = (current?: string): FormConfigType => [
    {
        name: 'SubscriberId',
        type: 'SubscriberId',
        schema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: {
                subscriber_id: {
                    type: 'string',
                    title: 'Subscriber ID',
                    description:
                        "Your seller app's subscriber ID, the one it signs with, e.g. seller.example.com. It matches your pull request to this session.",
                    pattern: SUBSCRIBER_ID,
                    minLength: 1,
                    ...(current ? { default: current } : {}),
                },
            },
            required: ['subscriber_id'],
            additionalProperties: true,
        },
    },
];

const withPull =
    (flowId: string, pull: GcrPull | undefined) =>
    (session: SessionCache): SessionCache => {
        const flow = session.flowConfigs[flowId];
        return {
            ...session,
            flowConfigs: {
                ...session.flowConfigs,
                [flowId]: { ...flow, meta: { ...flow.meta, pull } },
            },
        };
    };

export type PullCaseStart =
    /** Answer the page with this: the case needs input, or now waits for the pull. */
    | { waiting: true; response: ActionUponFlowResponse }
    /** Start the flow now, with these inputs. */
    | { waiting: false; inputs: unknown };

/** Starts the pull case: asks for the subscriber ID, then waits for that app's pull. */
export const beginPullCase = async (
    workbenchCache: WorkbenchCacheServiceType,
    params: {
        sessionId: string;
        session: SessionCache;
        flow: Flow;
        transactionId: string;
        inputs: unknown;
    }
): Promise<PullCaseStart> => {
    const { sessionId, session, flow, transactionId } = params;
    const sessions = workbenchCache.NpSessionalCacheService();

    // https://testing: the workbench plays the seller app too, so no app will send a pull
    if (flow.meta?.gcr?.testing) {
        await sessions.updateSession(
            sessionId,
            withPull(flow.id, {
                receivedAt: new Date().toISOString(),
                simulated: true,
                signatureValid: false,
                body: null,
                errors: [],
                flowId: flow.id,
                transactionId,
            })
        );
        return { waiting: false, inputs: { city_code: 'std:080' } };
    }

    const entered = (params.inputs as { subscriber_id?: unknown } | undefined)
        ?.subscriber_id;
    if (entered === undefined) {
        return {
            waiting: true,
            response: {
                success: true,
                message: 'The subscriber ID of the seller app is needed',
                inputs: subscriberIdInput(session.subscriberId),
            },
        };
    }
    const subscriberId = typeof entered === 'string' ? entered.trim() : '';
    if (!new RegExp(SUBSCRIBER_ID).test(subscriberId)) {
        throw new httpValidationError('Invalid inputs', [
            'subscriber_id is not a valid subscriber ID',
        ]);
    }
    await sessions.updateSession(sessionId, latest => ({
        ...withPull(flow.id, undefined)(latest),
        subscriberId,
    }));
    await sessions.saveGcrPullSessionId(
        subscriberId,
        session.domain,
        session.version,
        sessionId
    );
    return {
        waiting: true,
        response: { success: true, message: 'Waiting for the pull request' },
    };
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
        const session = await sessions().getSessionData(sessionId);
        const pullCase = Object.values(session.flowConfigs).find(isPullFlow);
        // Only while the case is the running flow, so that a pull cannot interrupt another
        if (!pullCase || session.activeFlow !== pullCase.id) {
            throw new GcrPullError(
                409,
                'The session is not waiting for a pull request. Start the "On-demand pull request" case on the workbench, then call again.',
                'CASE_NOT_RUNNING'
            );
        }

        const errors = [
            ...(signature.error ? [signature.error] : []),
            ...pullBodyErrors(body, session.domain),
        ];
        // One pull runs the case: another would start it again and replace its evidence
        if (!errors.length && pullCase.meta?.pull?.transactionId) {
            throw new GcrPullError(
                409,
                'A pull request was already accepted for this case. To send another, clear the case on the workbench and start it again.',
                'PULL_ALREADY_ACCEPTED'
            );
        }
        const transactionId = randomUUID();
        const pull: GcrPull = {
            receivedAt: new Date().toISOString(),
            subscriberId: signature.subscriberId,
            ukId: signature.ukId,
            signatureValid: !signature.error,
            body: body ?? null,
            errors,
            ...(errors.length ? {} : { flowId: pullCase.id, transactionId }),
        };

        // A rejected request, for its signer or its body, must not replace the
        // evidence of a pull that was accepted: S3 is evaluated on that one.
        if (!(errors.length && pullCase.meta?.pull?.transactionId)) {
            await sessions().updateSession(
                sessionId,
                withPull(pullCase.id, pull)
            );
        }

        if (errors.length) {
            logger.info('GCR pull request rejected', { sessionId, errors });
            throw new GcrPullError(
                signature.error ? 401 : 400,
                errors.join('; '),
                signature.error ? 'INVALID_SIGNATURE' : 'INVALID_PULL_REQUEST'
            );
        }

        try {
            // One search proves the case, so only the first city is searched
            await startFlow(sessionId, pullCase.id, transactionId, {
                city_code: pullCities(body)[0],
            });
        } catch (e) {
            logger.error(
                'GCR pull: could not start the flow',
                { sessionId },
                e
            );
            // Not an accepted pull: the seller app may call again
            await sessions().updateSession(
                sessionId,
                withPull(pullCase.id, {
                    ...pull,
                    flowId: undefined,
                    transactionId: undefined,
                    errors: ['the case could not be started'],
                })
            );
            throw new GcrPullError(
                409,
                'The pull request is valid but the case could not be started. Clear the case on the page and call again.',
                'CASE_NOT_STARTED'
            );
        }
        logger.info('GCR pull request accepted', { sessionId, transactionId });
        // The GCR's own reply, not a Beckn ACK
        return {
            success: true,
            message: 'Pull request accepted and queued',
            pull_id: transactionId,
            subscriber_id: signature.subscriberId,
            queued_at: pull.receivedAt,
            initiated_by: 'seller',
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
            typeof domain === 'string' && input.version
                ? await sessions().getGcrPullSessionId(
                      signer,
                      domain,
                      input.version
                  )
                : undefined;
        if (!sessionId) {
            throw new GcrPullError(
                404,
                `No session is waiting for a pull request from seller app ${signer} and domain ${typeof domain === 'string' && domain ? domain : '(none)'}. Start the "On-demand pull request" case on the workbench with this subscriber ID.`,
                'NO_GCR_SESSION'
            );
        }
        return acceptPull(sessionId, signature, input.body);
    };

    return { handlePull };
};

export type GcrPullService = ReturnType<typeof createGcrPullService>;
