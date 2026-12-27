import type axios from 'axios';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const derive = jest.fn();
jest.mock('@ondc/fd-contract', () => ({ deriveRouteTable: derive }), {
    virtual: true,
});

const spec = join(
    mkdtempSync(join(tmpdir(), 'fd-spec-')),
    'ondc-fd-protocol.yaml'
);
writeFileSync(spec, 'openapi: 3.1.0\n');
const TABLE = { domain: 'ONDC:FIS14:FD', version: '0.1.4', routes: [] };

/** Fresh modules, so the route table and spec caches start empty; axios from the same registry. */
function load() {
    let mod!: typeof import('./fd-config');
    let http!: typeof axios;
    jest.isolateModules(() => {
        // eslint-disable-next-line no-undef, @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        http = require('axios').default;
        // eslint-disable-next-line no-undef, @typescript-eslint/no-require-imports
        mod = require('./fd-config');
    });
    return { mod, http };
}

beforeEach(() => {
    process.env.FD_SPEC = spec;
    process.env.CONFIG_SERVICE_URL = 'http://config-service:5556';
    delete process.env.FD_ROUTE_TABLE;
    derive.mockReset().mockReturnValue(TABLE);
});
afterEach(() => jest.restoreAllMocks());

describe('FD route table source', () => {
    it('uses the config service when it has the table', async () => {
        const l = load();
        jest.spyOn(l.http, 'get').mockResolvedValue({
            data: { data: { from: 'db' } },
        });
        await expect(
            l.mod.fetchFdRouteTableSource('ONDC:FIS14:FD', '0.1.4')
        ).resolves.toEqual({ from: 'db' });
        expect(derive).not.toHaveBeenCalled();
    });

    it('derives the table from FD_SPEC when the config service has none (404)', async () => {
        const l = load();
        jest.spyOn(l.http, 'get').mockRejectedValue(
            Object.assign(new Error('404'), {
                isAxiosError: true,
                response: { status: 404 },
            })
        );
        await expect(
            l.mod.fetchFdRouteTableSource('ONDC:FIS14:FD', '0.1.4')
        ).resolves.toBe(TABLE);
        expect(derive).toHaveBeenCalledWith('openapi: 3.1.0\n');
    });

    it('refuses a derived table of another version', async () => {
        const l = load();
        jest.spyOn(l.http, 'get').mockResolvedValue({ data: {} });
        await expect(
            l.mod.fetchFdRouteTableSource('ONDC:FIS14:FD', '0.2.0')
        ).rejects.toThrow(/FD_SPEC is ONDC:FIS14:FD 0\.1\.4/);
    });

    it('still prefers FD_ROUTE_TABLE when it is set', async () => {
        const l = load();
        const file = join(
            mkdtempSync(join(tmpdir(), 'fd-routes-')),
            'fd_routes.yaml'
        );
        writeFileSync(file, 'formatVersion: 1\n');
        process.env.FD_ROUTE_TABLE = file;
        const get = jest.spyOn(l.http, 'get');
        await expect(
            l.mod.fetchFdRouteTableSource('ONDC:FIS14:FD', '0.1.4')
        ).resolves.toBe('formatVersion: 1\n');
        expect(get).not.toHaveBeenCalled();
        expect(derive).not.toHaveBeenCalled();
    });
});
