import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import axios from 'axios';
import { createCache } from '../cache/cache-factory';
import { WorkbenchCacheService } from '../service/cache/workbench-cache';
import {
    FdEngineUnavailableError,
    getFdRoute,
    openFdTransaction,
    resetFdEngineCache,
} from './engine';
import { FdConfigError, resetFdConfigCache } from './fd-config';
import { InternalServerError } from '../errors/custom-errors';

// The engine package, as §7 describes it. The real one is built by another workstream.
const mockEngine = {
    initialState: jest.fn((txId: string) => ({ txId, seen: [] as string[] })),
    observe: jest.fn(
        async (state: { seen: string[] }, msg: { action: string }) => ({
            state: { ...state, seen: [...state.seen, msg.action] },
            findings: [{ rule: 'x', detail: 'y' }],
        })
    ),
    draft: jest.fn(async (state: unknown) => ({
        state,
        body: { context: { action: 'on_x' } },
        pathParams: { applicationId: 'A' },
    })),
    sent: jest.fn((state: unknown) => state),
    replayFor: jest.fn(),
};
const mockCreateEngine = jest.fn((_cfg: unknown) => mockEngine);
const mockFind = jest.fn((action: string) =>
    action === 'quote_request' ? { action, mode: 'SYNC' } : undefined
);
const mockLoadRouteTable = jest.fn((_input: unknown) => ({ find: mockFind }));
jest.mock(
    '@ondc/fd-contract',
    () => ({
        createEngine: (cfg: unknown) => mockCreateEngine(cfg),
        loadRouteTable: (input: unknown) => mockLoadRouteTable(input),
        serialiseFdState: (s: unknown) => JSON.stringify(s),
        deserialiseFdState: (t: string) => JSON.parse(t),
    }),
    { virtual: true }
);

const FD = 'ONDC:FIS14:FD';
const key = {
    domain: FD,
    version: '0.1.4',
    transactionId: 'txn-1',
    subscriberUrl: 'https://np.example.com',
    npType: 'BAP' as const,
    counterparty: {
        subscriberId: 'np.example.com',
        subscriberUri: 'https://np.example.com',
    },
};

const dir = mkdtempSync(join(tmpdir(), 'fd-engine-test-'));
const specPath = join(dir, 'spec.yaml');
const routesPath = join(dir, 'fd_routes.yaml');
writeFileSync(specPath, 'openapi: 3.1.0\n');
writeFileSync(routesPath, 'x-fd-routes: {}\n');

const ENV_KEYS = [
    'FD_SPEC',
    'FD_ROUTE_TABLE',
    'FD_SUBSCRIBER_ID',
    'FD_SUBSCRIBER_URL_BASE',
    'FD_SIGNING_PRIVATE_KEY',
    'FD_UNIQUE_KEY_ID',
    'CONFIG_SERVICE_URL',
];

beforeEach(() => {
    resetFdEngineCache();
    resetFdConfigCache();
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.FD_SPEC = specPath;
    process.env.FD_ROUTE_TABLE = routesPath;
});

describe('FD engine adapter', () => {
    it('creates the engine from FD_SPEC, the route table and the env identity; NP=BAP → workbench is DEPOSIT_ISSUER', async () => {
        process.env.FD_SUBSCRIBER_ID = 'workbench.ondc.org';
        process.env.FD_SUBSCRIBER_URL_BASE = 'https://workbench.ondc.org/fd/';
        process.env.FD_SIGNING_PRIVATE_KEY = 'priv';
        process.env.FD_UNIQUE_KEY_ID = 'ukid-1';
        const cache = WorkbenchCacheService(createCache('mock'));
        const txn = await openFdTransaction(cache, key);
        expect(txn.role).toBe('DEPOSIT_ISSUER');
        expect(mockLoadRouteTable).toHaveBeenCalledWith('x-fd-routes: {}\n');
        expect(mockCreateEngine).toHaveBeenCalledWith({
            spec: 'openapi: 3.1.0\n',
            routes: { find: mockFind },
            identity: {
                subscriberId: 'workbench.ondc.org',
                subscriberUri: 'https://workbench.ondc.org/fd/issuer',
                signingPrivateKey: 'priv',
                uniqueKeyId: 'ukid-1',
            },
            role: 'DEPOSIT_ISSUER',
        });
    });

    it('NP=BPP → the workbench plays INVESTOR_APP at …/investor-app', async () => {
        process.env.API_SERVICE_URL = 'http://api-service.local';
        const cache = WorkbenchCacheService(createCache('mock'));
        const txn = await openFdTransaction(cache, { ...key, npType: 'BPP' });
        expect(txn.role).toBe('INVESTOR_APP');
        expect(mockCreateEngine).toHaveBeenCalledWith(
            expect.objectContaining({
                role: 'INVESTOR_APP',
                identity: {
                    subscriberId: 'api-service.local',
                    subscriberUri: `http://api-service.local/${FD}/0.1.4/investor-app`,
                },
            })
        );
    });

    it('starts a state, and persists it as FD_ENGINE_STATE::<txn>::<subscriberUrl> for 5 h', async () => {
        const cache0 = createCache('mock');
        const set = jest.spyOn(cache0, 'set');
        const cache = WorkbenchCacheService(cache0);
        const txn = await openFdTransaction(cache, key);
        expect(mockEngine.initialState).toHaveBeenCalledWith('txn-1');
        const obs = await txn.observe({
            body: {},
            action: 'application_create',
            method: 'POST',
        });
        expect(obs.findings).toEqual([{ rule: 'x', detail: 'y' }]);
        await txn.draft({ action: 'on_application_create' });
        expect(mockEngine.draft).toHaveBeenCalledWith(expect.anything(), {
            action: 'on_application_create',
            counterparty: key.counterparty,
        });
        await txn.save();
        expect(set).toHaveBeenCalledWith(
            'FD_ENGINE_STATE::txn-1::https://np.example.com',
            { txId: 'txn-1', seen: ['application_create'] },
            expect.anything(),
            5 * 60 * 60
        );

        // Reopening reads it back with deserialiseFdState.
        mockEngine.initialState.mockClear();
        const again = await openFdTransaction(cache, key);
        await again.observe({ body: {}, action: 'on_x', method: 'POST' });
        expect(mockEngine.initialState).not.toHaveBeenCalled();
        expect(mockEngine.observe).toHaveBeenLastCalledWith(
            { txId: 'txn-1', seen: ['application_create'] },
            expect.anything()
        );
    });

    it("an FD session's fixtures: read from Redis under its fdFixturesKey, one engine per fixture set", async () => {
        process.env.FD_SUBSCRIBER_ID = 'workbench.ondc.org';
        process.env.FD_SUBSCRIBER_URL_BASE = 'https://workbench.ondc.org/fd/';
        process.env.FD_SIGNING_PRIVATE_KEY = 'priv';
        process.env.FD_UNIQUE_KEY_ID = 'ukid-1';
        const cache0 = createCache('mock');
        const z = await import('zod');
        await cache0.set(
            'FDGEN::fixtures::aaa',
            { schemes: ['A'] },
            z.unknown()
        );
        const cache = WorkbenchCacheService(cache0);
        await (
            await openFdTransaction(cache, {
                ...key,
                fixturesKey: 'FDGEN::fixtures::aaa',
            })
        ).release();
        await (
            await openFdTransaction(cache, {
                ...key,
                fixturesKey: 'FDGEN::fixtures::aaa',
            })
        ).release();
        await (await openFdTransaction(cache, key)).release();
        expect(mockCreateEngine).toHaveBeenCalledTimes(2);
        expect(mockCreateEngine).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ fixtures: { schemes: ['A'] } })
        );
        expect(mockCreateEngine.mock.calls[1]?.[0]).not.toHaveProperty(
            'fixtures'
        );
        // Fixtures gone from Redis: the default engine, which is already cached.
        await (
            await openFdTransaction(cache, {
                ...key,
                fixturesKey: 'FDGEN::fixtures::gone',
            })
        ).release();
        expect(mockCreateEngine).toHaveBeenCalledTimes(2);
    });

    it('reads the route table from the config service when FD_ROUTE_TABLE is unset', async () => {
        delete process.env.FD_ROUTE_TABLE;
        process.env.CONFIG_SERVICE_URL = 'http://config.local';
        const table = { formatVersion: 1, routes: [] };
        const get = jest
            .spyOn(axios, 'get')
            .mockResolvedValue({ data: { data: table } });
        const route = await getFdRoute(FD, '0.1.4', 'quote_request');
        expect(route).toEqual({ action: 'quote_request', mode: 'SYNC' });
        expect(get).toHaveBeenCalledWith(
            'http://config.local/api-service/fdRoutes',
            {
                params: { domain: FD, version: '0.1.4' },
            }
        );
        expect(mockLoadRouteTable).toHaveBeenCalledWith(table);
        // Cached: a second lookup doesn't refetch.
        await getFdRoute(FD, '0.1.4', 'deposit_read');
        expect(get).toHaveBeenCalledTimes(1);
    });

    it('an engine that refuses its config fails with FdConfigError carrying the reason', async () => {
        mockCreateEngine.mockImplementationOnce(() => {
            throw new Error('identity needs signingPrivateKey and uniqueKeyId');
        });
        const open = openFdTransaction(
            WorkbenchCacheService(createCache('mock')),
            key
        );
        await expect(open).rejects.toBeInstanceOf(FdConfigError);
        await expect(open).rejects.toThrow(
            /DEPOSIT_ISSUER.*signingPrivateKey and uniqueKeyId/
        );
    });

    it('fails clearly when FD_SPEC is missing', async () => {
        delete process.env.FD_SPEC;
        await expect(
            openFdTransaction(WorkbenchCacheService(createCache('mock')), key)
        ).rejects.toThrow('FD_SPEC is not set');
    });
});

describe('FdEngineUnavailableError', () => {
    it('is an InternalServerError, so a request gets a 500 naming the cause', () => {
        const err = new FdEngineUnavailableError('x');
        expect(err).toBeInstanceOf(InternalServerError);
        expect(err.message).toContain('@ondc/fd-contract');
    });
});

describe('FD engine state lock', () => {
    /** The mock cache, plus the atomic primitives Redis gives the real one. */
    function lockingCache() {
        const base = createCache('mock');
        const raw = new Map<string, string>();
        return Object.assign(base, {
            async setIfAbsent(k: string, v: string) {
                if (raw.has(k)) return false;
                raw.set(k, v);
                return true;
            },
            async deleteIfValue(k: string, v: string) {
                if (raw.get(k) !== v) return false;
                raw.delete(k);
                return true;
            },
            raw,
        });
    }

    beforeEach(() => {
        process.env.FD_SIGNING_PRIVATE_KEY = 'priv';
        process.env.FD_UNIQUE_KEY_ID = 'ukid-1';
    });

    it('a second writer waits until the first saves, so neither update is lost', async () => {
        const cache0 = lockingCache();
        const cache = WorkbenchCacheService(cache0);
        const first = await openFdTransaction(cache, key);
        expect(cache0.raw.size).toBe(1);
        let secondOpened = false;
        const second = openFdTransaction(cache, key).then(t => {
            secondOpened = true;
            return t;
        });
        await new Promise(r => setTimeout(r, 60));
        expect(secondOpened).toBe(false);
        await first.observe({ body: {}, action: 'a1', method: 'POST' });
        await first.save();
        const txn2 = await second;
        await txn2.observe({ body: {}, action: 'a2', method: 'POST' });
        await txn2.save();
        expect(cache0.raw.size).toBe(0);
        const stored = await cache
            .FdCacheService()
            .getEngineState('txn-1', key.subscriberUrl);
        expect(JSON.parse(stored as string).seen).toEqual(['a1', 'a2']);
    });

    it('release() lets go without saving, and is idempotent', async () => {
        const cache0 = lockingCache();
        const cache = WorkbenchCacheService(cache0);
        const txn = await openFdTransaction(cache, key);
        await txn.release();
        await txn.release();
        expect(cache0.raw.size).toBe(0);
        const again = await openFdTransaction(cache, key);
        await again.save();
        expect(cache0.raw.size).toBe(0);
    });
});
