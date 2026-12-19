import { z } from 'zod';

export const DOCUMENT_TYPES = ['passport', 'drivers_license', 'proof_of_address'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** X-Document-Type header (lower-case enum, nothing else). */
export const documentTypeHeaderSchema = z.enum(DOCUMENT_TYPES);

export const listDocumentsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20),
    cursor: z.string().max(200).optional(),
    type: z.enum(DOCUMENT_TYPES).optional(),
  })
  .strict();

export const documentIdParamsSchema = z.object({ id: z.string().uuid() }).strict();
