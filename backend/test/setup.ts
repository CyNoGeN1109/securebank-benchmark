import { afterAll, beforeAll } from 'vitest';
import crypto from 'node:crypto';

const k = () => crypto.randomBytes(32).toString('base64');
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgres://securebank:securebank_dev@127.0.0.1:5432/securebank_test';
process.env.DATA_ENCRYPTION_KEY ??= k();
process.env.SESSION_PEPPER ??= k();
process.env.WEBHOOK_SIGNING_SECRET ??= k();
process.env.PUBLIC_ORIGIN ??= 'http://localhost:5173';
process.env.UPLOAD_DIR ??= `/tmp/securebank-test-uploads-${process.pid}`;

beforeAll(async () => {
  const { migrate } = await import('../src/core/migrate.js');
  await migrate();
});

afterAll(async () => {
  const { closePool } = await import('../src/core/db.js');
  await closePool();
});
