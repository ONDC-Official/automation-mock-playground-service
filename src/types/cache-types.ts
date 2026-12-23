import { z } from 'zod';
import { FlowSchema } from './flow-types';

export const ApiDataSchema = z.object({
    entryType: z.literal('API'),
    action: z.string(),
    payloadId: z.string(),
    messageId: z.string(),
    response: z.unknown(),
    timestamp: z.string(),
    /** FD only (the recorder sets them): the request a callback answers, and a replay flag. */
    inReplyTo: z.string().optional(),
    fdReplay: z.boolean().optional(),
});

export const FormApiTypeSchema = z.object({
    entryType: z.literal('FORM'),
    formType: z.enum([
        'HTML_FORM',
        'RES_FORM',
        'DYNAMIC_FORM',
        'HTML_FORM_MULTI',
        'html_form_multi',
    ]),
    formId: z.string(),
    submissionId: z.string().optional(),
    timestamp: z.string(),
    error: z.string().optional(),
});

export const HistoryTypeSchema = z.discriminatedUnion('entryType', [
    ApiDataSchema,
    FormApiTypeSchema,
]);

export const TransactionCacheSchema = z.object({
    sessionId: z.string().optional(),
    flowId: z.string(),
    latestAction: z.string(),
    latestTimestamp: z.string(),
    type: z.enum(['default', 'manual', '']).optional(),
    subscriberType: z.enum(['BAP', 'BPP']),
    messageIds: z.array(z.string()),
    apiList: z.array(HistoryTypeSchema),
});

export const SessionCacheSchema = z
    .object({
        transactionIds: z.array(z.string()),
        flowMap: z.record(z.string(), z.string().optional()),
        npType: z.enum(['BAP', 'BPP']),
        domain: z.string(),
        version: z.string(),
        subscriberId: z.string().optional(),
        subscriberUrl: z.string(),
        usecaseId: z.string(),
        env: z.enum(['STAGING', 'PRE-PRODUCTION', 'LOGGED-IN']),
        flowConfigs: z.record(z.string(), FlowSchema),
        formSubmissions: z
            .record(
                z.string(),
                z.object({
                    submitted: z.boolean(),
                    submission_id: z.string().optional(),
                    timestamp: z.string().optional(),
                    form_id: z.string().optional(),
                    formUrl: z.string().optional(),
                })
            )
            .optional(),
    })
    .loose();

export const ExpectationSchema = z.object({
    sessionId: z.string(),
    flowId: z.string(),
    expectedAction: z.string().optional(),
    expireAt: z.string(),
});

export const SubscriberCacheSchema = z.object({
    activeSessions: z.array(ExpectationSchema),
});

export type ApiData = z.infer<typeof ApiDataSchema>;
export type FormApiType = z.infer<typeof FormApiTypeSchema>;
export type HistoryType = z.infer<typeof HistoryTypeSchema>;
export type TransactionCache = z.infer<typeof TransactionCacheSchema>;
export type SessionCache = z.infer<typeof SessionCacheSchema>;
export type Expectation = z.infer<typeof ExpectationSchema>;
export type SubscriberCache = z.infer<typeof SubscriberCacheSchema>;

// What the mock needs of a GCR compliance session's state (written by the backend).
export const GcrSessionCacheSchema = z.object({
    role: z.string(),
    testBuyerId: z.string(),
    testBuyerUri: z.string().optional(),
    // where the domain's catalog_rejection carries its errors (from its deployed spec)
    catalogRejectionErrors: z.enum(['message.errors', 'errors']).optional(),
});

// The on-demand pull request (case S3) a seller app sent, kept as evidence.
export const GcrPullSchema = z.object({
    receivedAt: z.string(),
    subscriberId: z.string().optional(),
    ukId: z.string().optional(),
    signatureValid: z.boolean(),
    body: z.unknown(),
    errors: z.array(z.string()),
    // set when the request was accepted and started the case
    flowId: z.string().optional(),
    transactionId: z.string().optional(),
});

// The whole GCR state, for the pull: the backend's other fields are kept as they are.
export const GcrStateSchema = z
    .object({
        cases: z.array(
            z
                .object({
                    flowId: z.string(),
                    trigger: z.string().optional(),
                })
                .loose()
        ),
        pull: GcrPullSchema.optional(),
        testingPartner: z.unknown().optional(),
    })
    .loose();

export type GcrPull = z.infer<typeof GcrPullSchema>;
export type GcrState = z.infer<typeof GcrStateSchema>;
