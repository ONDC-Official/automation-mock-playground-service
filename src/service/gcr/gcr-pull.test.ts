import { z } from 'zod';
import { ICacheService } from '../../cache/cache-interface';
import { WorkbenchCacheService } from '../cache/workbench-cache';
import {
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

const setup = (gcr: Record<string, unknown> = {}) => {
    const store: Record<string, unknown> = {
        [SESSION]: {
            transactionIds: [],
            flowMap: {},
            npType: 'BPP',
            domain: DOMAIN,
            version: '1.2.5',
            subscriberUrl: 'https://seller.example/ondc',
            usecaseId: 'GCR_SELLER',
            env: 'STAGING',
            flowConfigs: {},
            sessionDifficulty: { gcrMode: true },
        },
        [`GCR_SESSION_${SESSION}`]: {
            role: 'seller',
            testBuyerId: 'gcr-test-buyer.wb.example',
            userId: 'u1',
            cases: [
                { flowId: 'GCR_S01', trigger: 'RUN' },
                { flowId: 'GCR_S03', trigger: 'NP_PULL' },
            ],
            ...gcr,
        },
        [`GCR_PULL_NP_${SELLER}|${DOMAIN}`]: SESSION,
    };
    const startFlow = jest.fn().mockResolvedValue({});
    const service = createGcrPullService(
        WorkbenchCacheService(memoryCache(store)),
        startFlow
    );
    const state = () => store[`GCR_SESSION_${SESSION}`] as Record<string, any>;
    return { store, startFlow, service, state };
};

const request = (body: unknown, subscriberId = SELLER) => ({
    authorization: signed(subscriberId),
    body,
});

describe('pullBodyErrors', () => {
    it('accepts city codes and the session domain', () => {
        expect(
            pullBodyErrors({ city: ['std:080', '*'], domain: DOMAIN }, DOMAIN)
        ).toEqual([]);
    });

    it('reports a missing city list and another domain', () => {
        expect(pullBodyErrors({ domain: 'ONDC:RET11' }, DOMAIN)).toEqual([
            'city must be a non-empty array of city codes',
            `domain must be ${DOMAIN}`,
        ]);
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
        const { service, startFlow, state, store } = setup();

        const result = await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN })
        );

        expect(result.message.ack.status).toBe('ACK');
        expect(startFlow).toHaveBeenCalledWith(
            SESSION,
            'GCR_S03',
            result.transaction_id,
            { city_code: 'std:080' }
        );
        expect(state().pull).toMatchObject({
            subscriberId: SELLER,
            ukId: 'k1',
            signatureValid: true,
            errors: [],
            flowId: 'GCR_S03',
            transactionId: result.transaction_id,
        });
        // the backend's own fields survive the rewrite
        expect(state()).toMatchObject({ role: 'seller', userId: 'u1' });
        expect(store[SESSION]).toMatchObject({
            activeFlow: 'GCR_S03',
            sessionDifficulty: { gcrMode: true },
        });
    });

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
        store['GCR_SESSION_session-120'] = store[`GCR_SESSION_${SESSION}`];

        await service.handlePull({
            ...request({ city: ['std:080'], domain: DOMAIN }),
            version: '1.2.0',
        });
        expect(startFlow.mock.calls[0][0]).toBe('session-120');

        // No versioned key for 1.2.5: the domain's newest session takes it.
        await service.handlePull({
            ...request({ city: ['std:080'], domain: DOMAIN }),
            version: '1.2.5',
        });
        expect(startFlow.mock.calls[1][0]).toBe(SESSION);
    });

    it('answers 401 without an Authorization header and does not start the case', async () => {
        const { service, startFlow } = setup();
        await expect(
            service.handlePull({ body: { city: ['std:080'], domain: DOMAIN } })
        ).rejects.toMatchObject({ status: 401, code: 'INVALID_SIGNATURE' });
        expect(startFlow).not.toHaveBeenCalled();
    });

    it('answers 401 for a keyId without a key ID, and keeps accepted evidence', async () => {
        const { service, startFlow, state } = setup();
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
        expect(state().pull.transactionId).toBe(accepted.transaction_id);
    });

    it('keeps accepted evidence when a later request has a bad body', async () => {
        const { service, startFlow, state } = setup();
        const accepted = await service.handlePull(
            request({ city: ['std:080'], domain: DOMAIN })
        );

        await expect(
            service.handlePull(request({ city: [], domain: DOMAIN }))
        ).rejects.toMatchObject({ status: 400, code: 'INVALID_PULL_REQUEST' });

        expect(startFlow).toHaveBeenCalledTimes(1);
        expect(state().pull).toMatchObject({
            transactionId: accepted.transaction_id,
            errors: [],
        });
    });

    it('answers 400 for a signed request with a bad body', async () => {
        const { service, startFlow, state } = setup();
        await expect(
            service.handlePull(request({ city: [], domain: DOMAIN }))
        ).rejects.toMatchObject({ status: 400, code: 'INVALID_PULL_REQUEST' });
        expect(startFlow).not.toHaveBeenCalled();
        expect(state().pull).toMatchObject({
            signatureValid: true,
            errors: ['city must be a non-empty array of city codes'],
        });
    });

    it('answers 409 when the case cannot be started', async () => {
        const { service, startFlow } = setup();
        startFlow.mockRejectedValue(new Error('busy'));
        await expect(
            service.handlePull(request({ city: ['std:080'], domain: DOMAIN }))
        ).rejects.toMatchObject({ status: 409, code: 'CASE_NOT_STARTED' });
    });
});

describe('sendTestPull', () => {
    it('sends a valid pull for a testing session', async () => {
        const { service, startFlow, state } = setup({
            testingPartner: { sessionId: 'p1' },
        });
        const result = await service.sendTestPull(SESSION, 'wb.example');
        expect(startFlow).toHaveBeenCalledWith(
            SESSION,
            'GCR_S03',
            result.transaction_id,
            { city_code: 'std:080' }
        );
        expect(state().pull).toMatchObject({
            subscriberId: 'wb.example',
            signatureValid: true,
            errors: [],
        });
    });

    it('answers 403 for a session that tests a real app', async () => {
        const { service } = setup();
        await expect(
            service.sendTestPull(SESSION, 'wb.example')
        ).rejects.toMatchObject({ status: 403 });
    });
});
