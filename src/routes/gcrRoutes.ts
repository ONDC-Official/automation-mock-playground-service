import { Router } from 'express';
import ServiceContainer from '../container/container';
import { gcrControllers } from '../controllers/gcr-controller';
import { createGcrPullService, flowStarter } from '../service/gcr/gcr-pull';

const gcrRouter = Router();

const container = ServiceContainer.getInstance();
const workbenchCache = container.getWorkbenchCacheService();

const gcrControllersInstance = gcrControllers(
    createGcrPullService(
        workbenchCache,
        flowStarter(workbenchCache, container.getQueueService())
    )
);

gcrRouter.post('/pull', gcrControllersInstance.pullCatalog);
gcrRouter.post('/test-pull', gcrControllersInstance.testPull);

export default gcrRouter;
