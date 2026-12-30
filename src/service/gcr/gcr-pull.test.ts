import { z } from 'zod';
import { ICacheService } from '../../cache/cache-interface';
import { WorkbenchCacheService } from '../cache/workbench-cache';
import { SessionCache } from '../../types/cache-types';
import {
    beginPullCase,
    createGcrPullService,
    GcrPullError,
    pullBodyErrors,
    readSigner,
} from './gcr-pull';

const SELLER = 'seller.example';
const DOMAIN = 'ONDC:RET10';
const SESSION = 'session-1';

const memoryCache = (store: Record<string, unknown>): ICacheService => ({
    get: async <T>(key: string, schema: z.ZodType<T>) =>
        key in store ? schema.parse(store[key]) : null,
    set: async (key, value, schema) => {
        store[key] = schema.parse(value);
    },
    delete: async key => {
        delete store[key];
    },
    exists: async key => key in store,
    deletePattern: async () => 0,
});

// ONIX has checked the signature against the registry before the pull gets here.
const signed = (subscriberId = SELLER, ukId = 'k1') =>
    `Signature keyId="${subscriberId}|${ukId}|ed25519",algorithm="ed25519",created="1",expires="2",headers="(created) (expires) digest",signature="c2ln"`;

const PULL_CASE = 'GCR_S03';
const BAD_CITY = 'city must be a code like std:080, a list of codes, or "*"';

const setup = ({
    activeFlow = PULL_CASE as string | null,
    gcr = {},
    session = {},
}: {
    activeFlow?: string | null;
    gcr?: Record<string, unknown>;
    session?: Record<string, unknown>;
} = {}) => {
    const store: Record<string, unknown> = {
        [SESSION]: {
            transactionIds: [],
            flowMap: {},
            npType: 'BPP',
            domain: DOMAIN,
            version: '1.2.5',
            subscriberUrl: 'https://seller.example/ondc',
            usecaseId: 'GROCERY',
            env: 'STAGING',
            activeFlow,
            flowConfigs: {
                Discovery: { id: 'Discovery', sequence: [], tags: ['A'] },
                [PULL_CASE]: {
                    id: PULL_CASE,
                    sequence: [],
                    meta: {
                        trigger: 'NP_PULL',
                        case: 'S3',
                        gcr: { role: 'seller', testBuyerId: 'tb', ...gcr },
                    },
                },
            },
            sessionDifficulty: {},
            ...session,
        },
        [`GCR_PULL_NP_${SELLER}|${DOMAIN}|1.2.5`]: SESSION,
    };
    const startFlow = jest.fn().mockResolvedValue({});
    const cache = WorkbenchCacheService(memoryCache(store));
    const service = createGcrPullService(cache, startFlow);
    const stored = () => store[SESSION] as Record<string, any>;
    const pull = () => stored().flowConfigs[PULL_CASE].meta.pull;
    const begin = (inputs?: unknown) =>
        beginPullCase(cache, {
            sessionId: SESSION,
            session: stored() as SessionCache,
            flow: stored().flowConfigs[PULL_CASE],
            transactionId: 'txn-1',
            inputs,
        });
    return { store, startFlow, service, stored, pull, begin };
};

const request = (body: unknown, subscriberId = SELLER) => ({
    authorization: signed(subscriberId),
    body,
    version: '1.2.5',
});

describe('pullBodyErrors', () => {
    it.each([[['std:080', '*']], ['std:080'], ['*'], [undefined]])(
        'accepts city %j with the session domain',
        city => {
            expect(pullBodyErrors({ city, domain: DOMAIN }, DOMAIN)).toEqual(
                []
            );
        }
    );

    it.each([[[]], ['Bengaluru'], [['std:080', 80]], [{}]])(
        'refuses city %j',
        city => {
            expect(pullBodyErrors({ city, domain: DOMAIN }, DOMAIN)).toEqual([
                BAD_CITY,
            ]);
        }
    );

    it('reports another domain, and a body that is missing', () => {
        const wrongDomain = [`domain must be ${DOMAIN}`];
        expect(pullBodyErrors({ domain: 'ONDC:RET11' }, DOMAIN)).toEqual(
            wrongDomain
        );
        expect(pullBodyErrors(null, DOMAIN)).toEqual(wrongDomain);
    });
});

describe('readSigner', () => {
    it('reads the subscriber ID and key ID from the keyId', () => {
        expect(readSigner(signed())).toEqual({
            subscriberId: SELLER,
            ukId: 'k1',
        });
    });

    it('needs the header and a full keyId', () => {
        expect(readSigner(undefined).error).toBe(
            'Authorization header is missing'
        );
        expect(readSigner('Signature keyId="seller.example"')).toMatchObject({
            subscriberId: SELLER,
            error: expect.stringContaining('keyId'),
        });
    });
});

describe('GCR catalogue pull', () => {
    it('starts the pull case and keeps the request as evidence', async () => {
        const { service, startFlow, pull, stored } = setup();

        const result = await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN })
        );

        expect(result).toEqual({
            success: true,
            message: 'Pull request accepted and queued',
            pull_id: expect.any(String),
            subscriber_id: SELLER,
            queued_at: expect.any(String),
            initiated_by: 'seller',
        });
        expect(startFlow).toHaveBeenCalledWith(
            SESSION,
            'GCR_S03',
            result.pull_id,
            { city_code: 'std:080' }
        );
        expect(pull()).toMatchObject({
            subscriberId: SELLER,
            ukId: 'k1',
            signatureValid: true,
            errors: [],
            flowId: 'GCR_S03',
            transactionId: result.pull_id,
        });
        // the rest of the session survives the rewrite
        expect(stored().flowConfigs[PULL_CASE].meta).toMatchObject({
            case: 'S3',
            gcr: { testBuyerId: 'tb' },
        });
        expect(stored().flowConfigs.Discovery.tags).toEqual(['A']);
    });

    it.each([
        ['one code', 'std:011', 'std:011'],
        ['a list', ['std:022', 'std:080'], 'std:022'],
        ['nothing', undefined, '*'],
    ])('searches the first city when given %s', async (_, city, searched) => {
        const { service, startFlow } = setup();
        await service.handlePull(request({ city, domain: DOMAIN }));
        expect(startFlow.mock.calls[0][3]).toEqual({ city_code: searched });
    });

    it.each([
        ['another flow is running', 'Discovery'],
        ['nothing is running', null],
    ])(
        'answers 409 and leaves the session alone when %s',
        async (_, active) => {
            const { service, startFlow, pull } = setup({ activeFlow: active });
            await expect(
                service.handlePull(
                    request({ city: ['std:080'], domain: DOMAIN })
                )
            ).rejects.toMatchObject({ status: 409, code: 'CASE_NOT_RUNNING' });
            expect(startFlow).not.toHaveBeenCalled();
            expect(pull()).toBeUndefined();
        }
    );

    it('answers 404 when the signer has no session for the domain', async () => {
        const { service } = setup();
        await expect(
            service.handlePull(
                request({ city: ['std:080'], domain: DOMAIN }, 'other.example')
            )
        ).rejects.toMatchObject({ status: 404, code: 'NO_GCR_SESSION' });
    });

    it('picks the session of the version the pull was sent to', async () => {
        const { service, startFlow, store } = setup();
        store[`GCR_PULL_NP_${SELLER}|${DOMAIN}|1.2.0`] = 'session-120';
        store['session-120'] = {
            ...(store[SESSION] as object),
            version: '1.2.0',
        };

        await service.handlePull({
            ...request({ city: ['std:080'], domain: DOMAIN }),
            version: '1.2.0',
        });
        expect(startFlow.mock.calls[0][0]).toBe('session-120');

        await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN })
        );
        expect(startFlow.mock.calls[1][0]).toBe(SESSION);
    });

    it('answers 401 without an Authorization header and does not start the case', async () => {
        const { service, startFlow } = setup();
        await expect(
            service.handlePull({
                body: { city: ['std:080'], domain: DOMAIN },
            })
        ).rejects.toMatchObject({ status: 401, code: 'INVALID_SIGNATURE' });
        expect(startFlow).not.toHaveBeenCalled();
    });

    it('answers 401 for a keyId without a key ID, and keeps accepted evidence', async () => {
        const { service, startFlow, pull } = setup();
        const accepted = await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN })
        );

        await expect(
            service.handlePull({
                authorization: 'Signature keyId="seller.example"',
                body: { city: ['std:080'], domain: DOMAIN },
            })
        ).rejects.toBeInstanceOf(GcrPullError);

        expect(startFlow).toHaveBeenCalledTimes(1);
        expect(pull().transactionId).toBe(accepted.pull_id);
    });

    it('keeps accepted evidence when a later request has a bad body', async () => {
        const { service, startFlow, pull } = setup();
        const accepted = await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN })
        );

        await expect(
            service.handlePull(request({ city: [], domain: DOMAIN }))
        ).rejects.toMatchObject({ status: 400, code: 'INVALID_PULL_REQUEST' });

        expect(startFlow).toHaveBeenCalledTimes(1);
        expect(pull()).toMatchObject({
            transactionId: accepted.pull_id,
            errors: [],
        });
    });

    it('answers 400 for a signed request with a bad body', async () => {
        const { service, startFlow, pull } = setup();
        await expect(
            service.handlePull(request({ city: [], domain: DOMAIN }))
        ).rejects.toMatchObject({ status: 400, code: 'INVALID_PULL_REQUEST' });
        expect(startFlow).not.toHaveBeenCalled();
        expect(pull()).toMatchObject({
            signatureValid: true,
            errors: [BAD_CITY],
        });
    });

    it('answers 409 to a second pull, until the case is started again', async () => {
        const { service, startFlow, pull, begin } = setup();
        const body = { city: ['std:080'], domain: DOMAIN };
        const accepted = await service.handlePull(request(body));

        await expect(service.handlePull(request(body))).rejects.toMatchObject({
            status: 409,
            code: 'PULL_ALREADY_ACCEPTED',
        });
        expect(startFlow).toHaveBeenCalledTimes(1);
        expect(pull().transactionId).toBe(accepted.pull_id);

        await begin({ subscriber_id: SELLER });
        const again = await service.handlePull(request(body));
        expect(pull().transactionId).toBe(again.pull_id);
    });

    it('answers 409 when the case cannot be started, and accepts a retry', async () => {
        const { service, startFlow, pull } = setup();
        const body = { city: ['std:080'], domain: DOMAIN };
        startFlow.mockRejectedValueOnce(new Error('busy'));
        await expect(service.handlePull(request(body))).rejects.toMatchObject({
            status: 409,
            code: 'CASE_NOT_STARTED',
        });
        expect(pull().transactionId).toBeUndefined();
        expect(pull().errors).toEqual(['the case could not be started']);

        const accepted = await service.handlePull(request(body));
        expect(pull()).toMatchObject({
            transactionId: accepted.pull_id,
            errors: [],
        });
    });
});

describe('beginPullCase', () => {
    it('asks for the subscriber ID, offering the one the session knows', async () => {
        const { begin } = setup({ session: { subscriberId: SELLER } });
        const start = await begin();
        const inputs = (start as any).response.inputs;
        expect(start.waiting).toBe(true);
        expect(inputs[0].schema).toMatchObject({
            required: ['subscriber_id'],
            properties: { subscriber_id: { default: SELLER } },
        });
    });

    it('saves the subscriber ID and waits for its pull', async () => {
        const { begin, stored, store, service, startFlow } = setup();
        const start = await begin({ subscriber_id: ' New.Example ' });
        expect(start).toMatchObject({ waiting: true });
        expect((start as any).response.inputs).toBeUndefined();
        expect(stored().subscriberId).toBe('New.Example');
        expect(store[`GCR_PULL_NP_new.example|${DOMAIN}|1.2.5`]).toBe(SESSION);

        await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN }, 'new.example')
        );
        expect(startFlow).toHaveBeenCalledTimes(1);
    });

    it('drops the evidence of the previous run', async () => {
        const { begin, service, pull } = setup();
        await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN })
        );
        expect(pull()).toBeDefined();
        await begin({ subscriber_id: SELLER });
        expect(pull()).toBeUndefined();
    });

    it('refuses an ID that cannot be a subscriber ID', async () => {
        await expect(
            setup().begin({ subscriber_id: 'a b|c' })
        ).rejects.toMatchObject({ name: 'httpValidationError' });
    });

    it('starts at once when the workbench plays the seller app', async () => {
        const { begin, pull } = setup({ gcr: { testing: true } });
        expect(await begin()).toEqual({
            waiting: false,
            inputs: { city_code: 'std:080' },
        });
        expect(pull()).toMatchObject({
            simulated: true,
            signatureValid: false,
            flowId: PULL_CASE,
            transactionId: 'txn-1',
        });
    });
});
