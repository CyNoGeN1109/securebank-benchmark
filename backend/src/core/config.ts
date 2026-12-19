import { z } from 'zod';

const b64Key = z
  .string()
  .min(1)
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes base64');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DATABASE_URL: z.string().url(),
  DATA_ENCRYPTION_KEY: b64Key,
  SESSION_PEPPER: b64Key,
  WEBHOOK_SIGNING_SECRET: b64Key,
  PUBLIC_ORIGIN: z.string().url(),
  UPLOAD_DIR: z.string().min(1).default('./var/uploads'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(1).max(60).default(15),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(24).default(8),
});

export type Config = z.infer<typeof schema>;

let cached: Config | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  return parsed.data;
}

export function config(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

export function resetConfigForTests(): void {
  cached = undefined;
}

export const isProduction = (): boolean => config().NODE_ENV === 'production';
