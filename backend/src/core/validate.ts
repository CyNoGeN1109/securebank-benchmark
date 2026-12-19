import type { Request } from 'express';
import { z } from 'zod';
import { badRequest } from './errors.js';

/** Validate an input object with a strict zod schema; throws 400 on failure. */
export function parse<S extends z.ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw badRequest(
      'Validation failed',
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

export const body = <S extends z.ZodTypeAny>(req: Request, schema: S) => parse(schema, req.body);
export const params = <S extends z.ZodTypeAny>(req: Request, schema: S) => parse(schema, req.params);
export const queryParams = <S extends z.ZodTypeAny>(req: Request, schema: S) => parse(schema, req.query);

export const uuid = z.string().uuid();
export const idParam = z.object({ id: uuid }).strict();

export const pagination = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(200).optional(),
  })
  .strict();
