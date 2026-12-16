import {
    createHash,
    createPublicKey,
    generateKeyPairSync,
    randomUUID,
    sign,
    verify,
} from 'crypto';
import axios from 'axios';
import { IQueueService } from '../../queue/IQueueService';
import { GcrPull } from '../../types/cache-types';
import { fetchFlow } from '../../utils/flow-utils';
import logger from '../../utils/logger';
import { WorkbenchCacheServiceType } from '../cache/workbench-cache';
import { actOnFlowService } from '../flows/process-flow';

/**
 * On-demand pull (GCR test case S3): the seller app asks the GCR to pull its
 * catalogue by calling POST mgmt/api/v1/catalog/pull, signed like a Beckn call.
 * It is not a Beckn action: the API service only proxies it here. A valid
 * request starts the case's flow, which sends the search.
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

const trimSlash = (url: string) => url.replace(/\/+$/, '');

/** Seconds a signature may be ahead of or behind this server's clock. */
const CLOCK_SKEW = 60;

export type LookupSigningKey = (
    subscriberId: string,
    ukId: string
) => Promise<string | undefined>;

const lookupSigningKey: LookupSigningKey = async (subscriberId, ukId) => {
    const registryUrl = trimSlash(process.env.GCR_REGISTRY_URL || '');
    const response = await axios.post(`${registryUrl}/lookup`, {
        subscriber_id: subscriberId,
        ukId,
    });
    return response.data?.[0]?.signing_public_key;
};

const headerField = (header: string, name: string) =>
    new RegExp(`${name}="([^"]*)"`).exec(header)?.[1];

// DER prefix that turns a raw 32-byte ed25519 public key into a SubjectPublicKeyInfo
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const toPublicKey = (base64Key: string) => {
    const key = Buffer.from(base64Key, 'base64');
    return createPublicKey({
        key:
            key.length === 32 ? Buffer.concat([ED25519_SPKI_PREFIX, key]) : key,
        format: 'der',
        type: 'spki',
    });
};

const signingString = (created: number, expires: number, rawBody: Buffer) => {
    const digest = createHash('blake2b512').update(rawBody).digest('base64');
    return `(created): ${created}\n(expires): ${expires}\ndigest: BLAKE-512=${digest}`;
};

/**
 * Checks an ONDC Authorization header against the exact bytes of the body.
 * Returns the signer and the reason the signature is not acceptable, if any.
 */
export const verifyOndcSignature = async (
    header: string | undefined,
    rawBody: Buffer,
    lookup: LookupSigningKey = lookupSigningKey,
    now: number = Math.floor(Date.now() / 1000)
): Promise<{ subscriberId?: string; ukId?: string; error?: string }> => {
    if (!header) return { error: 'Authorization header is missing' };
    const [subscriberId, ukId] = (headerField(header, 'keyId') ?? '').split(
        '|'
    );
    const created = Number(headerField(header, 'created'));
    const expires = Number(headerField(header, 'expires'));
    const signature = headerField(header, 'signature');
    if (!subscriberId || !ukId || !created || !expires || !signature) {
        return {
            subscriberId,
            ukId,
            error: 'Authorization header needs keyId, created, expires and signature',
        };
    }
    const signer = { subscriberId, ukId };
    if (created > now + CLOCK_SKEW || expires < now - CLOCK_SKEW) {
        return { ...signer, error: 'Signature is expired or not yet valid' };
    }
    let publicKey: string | undefined;
    try {
        publicKey = await lookup(subscriberId, ukId);
    } catch {
        return { ...signer, error: 'Registry lookup failed' };
    }
    if (!publicKey) {
        return {
            ...signer,
            error: `${subscriberId} was not found in the registry`,
        };
    }
    let valid = false;
    try {
        valid = verify(
            null,
            Buffer.from(signingString(created, expires, rawBody)),
            toPublicKey(publicKey),
            Buffer.from(signature, 'base64')
        );
    } catch {
        valid = false;
    }
    return valid
        ? signer
        : { ...signer, error: 'Signature does not match the request body' };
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
    rawBody: Buffer;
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
    startFlow: StartFlow,
    registryLookup?: LookupSigningKey
) => {
    const sessions = () => workbenchCache.NpSessionalCacheService();

    const acceptPull = async (
        sessionId: string,
        input: PullRequestInput,
        lookup = registryLookup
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

        const signature = await verifyOndcSignature(
            input.authorization,
            input.rawBody,
            lookup
        );
        const errors = [
            ...(signature.error ? [signature.error] : []),
            ...pullBodyErrors(input.body, session.domain),
        ];
        const transactionId = randomUUID();
        const pull: GcrPull = {
            receivedAt: new Date().toISOString(),
            subscriberId: signature.subscriberId,
            ukId: signature.ukId,
            signatureValid: !signature.error,
            body: input.body ?? null,
            errors,
            ...(errors.length
                ? {}
                : { flowId: pullCase.flowId, transactionId }),
        };

        // The signer is only a claim until the signature verifies: a request that
        // fails it must not replace the evidence of a pull that was accepted.
        if (!(signature.error && gcr.pull?.transactionId)) {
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
            const cities = (input.body as { city: string[] }).city;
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
        const signer = headerField(input.authorization ?? '', 'keyId')?.split(
            '|'
        )[0];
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
        return acceptPull(sessionId, input);
    };

    /**
     * Testing sessions have no seller app to call the pull URL, so the page
     * asks for the request. It is signed with a one-off key and goes through
     * the same checks as a seller app's request.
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
        const body = { city: ['std:080'], domain: session.domain };
        const rawBody = Buffer.from(JSON.stringify(body));
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        const created = Math.floor(Date.now() / 1000);
        const expires = created + 300;
        const signature = sign(
            null,
            Buffer.from(signingString(created, expires, rawBody)),
            privateKey
        ).toString('base64');
        const authorization = `Signature keyId="${subscriberId}|test-pull|ed25519",algorithm="ed25519",created="${created}",expires="${expires}",headers="(created) (expires) digest",signature="${signature}"`;
        return acceptPull(
            sessionId,
            { authorization, rawBody, body },
            async () =>
                publicKey
                    .export({ format: 'der', type: 'spki' })
                    .toString('base64')
        );
    };

    return { handlePull, sendTestPull };
};

export type GcrPullService = ReturnType<typeof createGcrPullService>;
