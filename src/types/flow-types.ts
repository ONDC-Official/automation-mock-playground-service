import { z } from 'zod';

export const FormFieldConfigTypeSchema: z.ZodType<unknown> = z.lazy(() =>
    z
        .object({
            name: z.string().optional(),
            label: z.string().optional(),
            type: z.string().optional(),
            payloadField: z.string().optional(),
            values: z.array(z.string()).optional(),
            defaultValue: z.string().optional(),
            input: z.array(FormFieldConfigTypeSchema).optional(),
            schema: z.record(z.string(), z.any()).optional(),
        })
        .loose()
);

export const FormConfigTypeSchema = z.array(FormFieldConfigTypeSchema);

export const SequenceStepSchema = z.object({
    key: z.string(),
    type: z.string(),
    unsolicited: z.boolean(),
    description: z.string().optional(),
    pair: z.string().nullable(),
    owner: z.enum(['BAP', 'BPP']),
    stackable: z.boolean().optional(),
    input: FormConfigTypeSchema.optional(),
    expect: z.boolean().optional(),
    label: z.string().optional(),
    force_proceed: z.boolean().optional(),
    repeat: z.number().optional(),
    manual: z.boolean().optional(),
});

// What a GCR compliance case needs beyond a normal flow, set by the backend when it
// adds the case to a session. It lives on the flow because the case runs in the same
// session as the normal flows.
export const GcrFlowDataSchema = z
    .object({
        role: z.string(),
        testBuyerId: z.string(),
        testBuyerUri: z.string().optional(),
        // https://testing: the workbench plays the participant's app too
        testing: z.boolean().optional(),
        // where the domain's catalog_rejection carries its errors (from its deployed spec)
        catalogRejectionErrors: z.enum(['message.errors', 'errors']).optional(),
    })
    .loose();

// The on-demand pull request (case S3) a seller app sent, kept as evidence.
export const GcrPullSchema = z.object({
    receivedAt: z.string(),
    subscriberId: z.string().optional(),
    ukId: z.string().optional(),
    signatureValid: z.boolean(),
    // https://testing: the workbench started the case itself, no request was sent
    simulated: z.boolean().optional(),
    body: z.unknown(),
    errors: z.array(z.string()),
    // set when the request was accepted and started the case
    flowId: z.string().optional(),
    transactionId: z.string().optional(),
});

export const FlowMetaSchema = z
    .object({
        trigger: z.string().optional(),
        gcr: GcrFlowDataSchema.optional(),
        pull: GcrPullSchema.optional(),
    })
    .loose();

// Loose: this service rewrites sessions, and the page needs the fields it does not
// use itself (tags, for one).
export const FlowSchema = z
    .object({
        id: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        sequence: z.array(SequenceStepSchema),
        extraSequence: z.array(SequenceStepSchema).optional(),
        // another build may use the name for something else: that must not fail a session
        meta: FlowMetaSchema.optional().catch(undefined),
    })
    .loose();

export const DomainSchema = z.object({
    name: z.string(),
    flows: z.array(FlowSchema),
});

export const FetchFlowsResponseSchema = z.object({
    domain: z.array(DomainSchema),
});

export type FormFieldConfigType = z.infer<typeof FormFieldConfigTypeSchema>;
export type FormConfigType = z.infer<typeof FormConfigTypeSchema>;
export type SequenceStep = z.infer<typeof SequenceStepSchema>;
export type GcrPull = z.infer<typeof GcrPullSchema>;
export type Flow = z.infer<typeof FlowSchema>;
export type Domain = z.infer<typeof DomainSchema>;
export type FetchFlowsResponse = z.infer<typeof FetchFlowsResponseSchema>;
