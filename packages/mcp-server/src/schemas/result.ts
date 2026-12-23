/**
 * Published form of a tool result.
 *
 * Clients may validate the structured content of every result, error results
 * included, against the published output schema, and reject members that it
 * does not declare. The published schema therefore covers what the server adds
 * to each result and the error form, in which the members of a successful
 * result are absent. The refinement is not published: with it, the server
 * itself still refuses to send an incomplete successful result.
 */

import { z } from 'zod';

const ResultMetaSchema = z.object({
  serverName: z.string().optional(),
  serverVersion: z.string(),
  policyHash: z.string(),
  protocolVersion: z.string(),
  wireFormatVersion: z.string().optional(),
  registeredTools: z.array(z.string()).optional(),
});

/** Output schema to publish for a tool whose successful result has the given form. */
export function toolResultSchema<S extends z.ZodRawShape>(success: z.ZodObject<S>) {
  const published = success.partial().extend({
    _meta: ResultMetaSchema,
    ok: 'ok' in success.shape ? z.boolean() : z.boolean().optional(),
    code: z.string().optional().describe('Error code of a failed call or verification'),
    message: z.string().optional(),
    error: z.string().optional(),
    retryable: z.boolean().optional(),
    next_action: z.string().optional(),
  });
  return published.refine((result) => success.safeParse(result).success, 'incomplete result');
}
