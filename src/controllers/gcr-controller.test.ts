import { pullVersion } from './gcr-controller';

describe('pullVersion', () => {
    it('reads the version of the URL the API service forwarded the pull to', () => {
        expect(pullVersion('/mock/ONDC:RET12/1.2.0/gcr/pull')).toBe('1.2.0');
        expect(pullVersion('/mock/ONDC%3ARET12/1.2.5/gcr/pull?x=1')).toBe(
            '1.2.5'
        );
    });

    it('has none on the playground route', () => {
        expect(pullVersion('/mock/playground/gcr/pull')).toBeUndefined();
    });
});
