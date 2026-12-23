import { isFdDomain } from './constants';

describe('isFdDomain and FD_ENABLED', () => {
    afterEach(() => delete process.env.FD_ENABLED);

    it('unset: FD is on, Beckn domains are not FD', () => {
        expect(isFdDomain('ONDC:FIS14:FD')).toBe(true);
        expect(isFdDomain(' ONDC:FIS14:FD ')).toBe(true);
        expect(isFdDomain('ONDC:FIS12')).toBe(false);
        expect(isFdDomain(undefined)).toBe(false);
    });

    it.each(['0', 'false', 'OFF', 'no'])(
        'FD_ENABLED=%s: no domain is FD',
        v => {
            process.env.FD_ENABLED = v;
            expect(isFdDomain('ONDC:FIS14:FD')).toBe(false);
            expect(isFdDomain('ONDC:FIS12')).toBe(false);
        }
    );

    it.each(['1', 'true', ''])('FD_ENABLED=%s: FD is on', v => {
        process.env.FD_ENABLED = v;
        expect(isFdDomain('ONDC:FIS14:FD')).toBe(true);
    });
});
