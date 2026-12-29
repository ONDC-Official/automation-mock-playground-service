import { Request, Response } from 'express';
import { GcrPullError, GcrPullService } from '../service/gcr/gcr-pull';
import { logError } from '../utils/req-utils';
import { sendJson } from '../utils/res-utils';

const sendPullError = (req: Request, res: Response, error: unknown) => {
    if (error instanceof GcrPullError) {
        return sendJson(res, error.status, {
            ...(error.code ? { code: error.code } : {}),
            message: error.message,
        });
    }
    logError(req, 'GCR pull request failed', error);
    return sendJson(res, 500, {
        message: 'Error handling the GCR pull request',
    });
};

// The API service forwards a pull to /mock/<domain>/<version>/gcr/pull. The routers
// do not merge params, so the version is read from the URL.
export const pullVersion = (originalUrl: string) =>
    /\/mock\/[^/]+\/([^/]+)\/gcr\/pull/.exec(originalUrl.split('?')[0])?.[1];

export const gcrControllers = (pullService: GcrPullService) => ({
    // The seller app's request, proxied by the API service once ONIX has checked its signature.
    pullCatalog: async (req: Request, res: Response) => {
        try {
            const result = await pullService.handlePull({
                authorization: req.headers.authorization,
                body: req.body,
                version: pullVersion(req.originalUrl),
            });
            sendJson(res, 200, result);
        } catch (error) {
            sendPullError(req, res, error);
        }
    },
});
