import axios from 'axios';
import { MockRunnerConfig } from '../types/mock-runner-types';
import logger from './logger';

// Resolve a step config by action id across main steps then extra steps.
function findActionConfig(
    config: MockRunnerConfig,
    actionId: string
): MockRunnerConfig['steps'][0] | undefined {
    return (
        config.steps?.find(step => step.action_id === actionId) ??
        config.extra_steps?.steps.find(step => step.action_id === actionId)
    );
}

export function getSaveDataConfig(config: MockRunnerConfig, actionId: string) {
    const actionConfig = findActionConfig(config, actionId);
    if (!actionConfig) {
        throw new Error(`Action config not found for actionId: ${actionId}`);
    }
    return actionConfig?.mock.saveData;
}

export function getConfigStep(
    config: MockRunnerConfig,
    actionId: string
): MockRunnerConfig['steps'][0] {
    const actionConfig = findActionConfig(config, actionId);
    if (!actionConfig) {
        throw new Error(`Action config not found for actionId: ${actionId}`);
    }
    return actionConfig;
}

export async function fetchMockRunnerConfigFromService(
    domain: string,
    version: string,
    flowId: string,
    usecaseId: string
) {
    try {
        const data = await axios.get(
            process.env.CONFIG_SERVICE_URL + `/mock/playground`,
            {
                params: {
                    domain,
                    version,
                    flowId,
                    usecase: usecaseId,
                },
            }
        );
        return data.data as MockRunnerConfig;
    } catch (error) {
        logger.error(
            `Failed to fetch mock runner config for ${domain}/${version}/${flowId}/${usecaseId}`,
            {},
            error
        );
        throw error;
    }
}

// GCR compliance flows are not tied to a retail domain: they live in their own
// build and are selected by the session's use case (GCR_SELLER / GCR_BUYER).
export const GCR_BUILD_DOMAIN = 'ONDC:GCR';

export function isGcrUsecase(usecaseId?: string): boolean {
    return typeof usecaseId === 'string' && usecaseId.startsWith('GCR_');
}

export function isGcrFlow(flowId?: string): boolean {
    return typeof flowId === 'string' && flowId.startsWith('GCR_');
}

export async function fetchGcrMockRunnerConfigFromService(
    flowId: string,
    usecaseId: string
) {
    const baseUrl =
        process.env.GCR_CONFIG_SERVICE_URL || process.env.CONFIG_SERVICE_URL;
    const role = usecaseId === 'GCR_BUYER' ? 'buyer' : 'seller';
    try {
        const data = await axios.get(baseUrl + `/gcr/mock/playground`, {
            params: { role, flowId },
        });
        return data.data as MockRunnerConfig;
    } catch (error) {
        logger.error(
            `Failed to fetch GCR mock runner config for ${flowId}/${usecaseId}`,
            {},
            error
        );
        throw error;
    }
}

// export function createMockSubscriberID(mockType: 'BAP' | 'BPP') {
//     let apiServiceUrl =
//         process.env.API_SERVICE_URL ||
//         'https://dev-automation.ondc.org/api-service';
//     if (apiServiceUrl.endsWith('/')) {
//         apiServiceUrl = apiServiceUrl.slice(0, -1);
//     }
//     const ownerId = apiServiceUrl.split('//')[1].split('/')[0];
//     playgroundConfig.transaction_data.bap_id =
//         playgroundConfig.transaction_data.bpp_id = ownerId;
//     playgroundConfig.transaction_data.bap_uri = `${apiServiceUrl}/${playgroundConfig.meta.domain}/${playgroundConfig.meta.version}/buyer`;
//     playgroundConfig.transaction_data.bpp_uri = `${apiServiceUrl}/${playgroundConfig.meta.domain}/${playgroundConfig.meta.version}/seller`;
// }
