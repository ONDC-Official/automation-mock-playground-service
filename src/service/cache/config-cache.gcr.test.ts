import axios from 'axios';
import { ICacheService } from '../../cache/cache-interface';
import { newMockRunnerConfigCache } from './config-cache';
import { reduceApiDataList } from '../flows/mapper/reduce-history';
import { HistoryType } from '../../types/cache-types';

jest.mock('axios');
const mockedGet = axios.get as jest.Mock;

const gcrConfig = () => ({
    meta: {
        domain: 'ONDC:GCR',
        version: '1.0.0',
        flowId: 'GCR_S01_GENERIC_FULL_CATALOG',
        use_case_id: 'GCR_SELLER',
    },
    transaction_data: {},
    steps: [],
    transaction_history: [],
    validationLib: '',
    helperLib: '',
});

const memoryCache = () => {
    const store = new Map<string, unknown>();
    const cache = {
        get: jest.fn(async (key: string) => store.get(key) ?? null),
        set: jest.fn(async (key: string, value: unknown) => {
            store.set(key, value);
        }),
        deletePattern: jest.fn(async () => 0),
    } as unknown as ICacheService;
    return { cache, store };
};

describe('GCR flow configs', () => {
    beforeEach(() => {
        mockedGet.mockReset();
        mockedGet.mockImplementation(async () => ({ data: gcrConfig() }));
        process.env.API_SERVICE_URL = 'https://wb.example/api-service';
        process.env.CONFIG_SERVICE_URL = 'https://config.example';
        process.env.GCR_CONFIG_SERVICE_URL = 'http://gcr-config.example';
    });

    it('loads a GCR flow from the GCR endpoint and runs it on the session domain', async () => {
        const { cache, store } = memoryCache();
        const configCache = newMockRunnerConfigCache(cache, cache);

        const config = await configCache.getMockRunnerConfig(
            'ONDC:RET10',
            '1.2.5',
            'GCR_S01_GENERIC_FULL_CATALOG',
            'GCR_SELLER'
        );

        expect(mockedGet).toHaveBeenCalledWith(
            'http://gcr-config.example/gcr/mock/playground',
            {
                params: {
                    role: 'seller',
                    flowId: 'GCR_S01_GENERIC_FULL_CATALOG',
                },
            }
        );
        expect(config.meta.domain).toBe('ONDC:RET10');
        expect(config.meta.version).toBe('1.2.5');
        expect(config.transaction_data.bpp_uri).toBe(
            'https://wb.example/api-service/ONDC:RET10/1.2.5/seller'
        );
        expect([...store.keys()]).toEqual([
            'ONDC:GCR@ONDC:RET10::1.2.5::GCR_S01_GENERIC_FULL_CATALOG::GCR_SELLER',
        ]);
    });

    it('asks for the buyer role for GCR_BUYER and caches per retail domain', async () => {
        const { cache, store } = memoryCache();
        const configCache = newMockRunnerConfigCache(cache, cache);

        await configCache.getMockRunnerConfig(
            'ONDC:RET10',
            '1.2.5',
            'GCR_B01_FULL_CATALOG_SEARCH',
            'GCR_BUYER'
        );
        await configCache.getMockRunnerConfig(
            'ONDC:RET11',
            '1.2.5',
            'GCR_B01_FULL_CATALOG_SEARCH',
            'GCR_BUYER'
        );

        expect(mockedGet.mock.calls[0][1].params.role).toBe('buyer');
        expect(store.size).toBe(2);
    });

    it('leaves other use cases on the regular config endpoint', async () => {
        const { cache } = memoryCache();
        const configCache = newMockRunnerConfigCache(cache, cache);

        await configCache.getMockRunnerConfig(
            'ONDC:RET10',
            '1.2.5',
            'Discovery_Flow_full_catalog',
            'GROCERY'
        );

        expect(mockedGet.mock.calls[0][0]).toBe(
            'https://config.example/mock/playground'
        );
    });
});

describe('reduceApiDataList keepRepeats', () => {
    const call = (payloadId: string, timestamp: string) =>
        ({
            action: 'on_search',
            messageId: 'm1',
            payloadId,
            timestamp,
            response: { message: { ack: { status: 'ACK' } } },
        }) as unknown as HistoryType;
    const calls = [
        call('p1', '2026-01-01T00:00:00.000Z'),
        call('p2', '2026-01-01T00:00:01.000Z'),
    ];

    it('groups calls with the same action and message_id by default', () => {
        expect(reduceApiDataList(calls)).toHaveLength(1);
    });

    it('keeps each call when asked to', () => {
        expect(reduceApiDataList(calls, { keepRepeats: true })).toHaveLength(2);
    });
});
