import { describe, expect, it } from 'vitest';
import { query, queryOne } from '../../src/core/db.js';
import { module } from '../../src/modules/auth/index.js';
import { purgeAuthArtifactsJob } from '../../src/modules/auth/jobs.js';
import { createUser } from '../helpers.js';

describe('auth module definition and housekeeping', () => {
  it('mounts /api/auth and /api/me and registers its job', () => {
    expect(module.name).toBe('auth');
    expect(module.mounts.map((m) => m.basePath)).toEqual(['/api/auth', '/api/me']);
    expect(module.jobs?.map((j) => j.name)).toContain('auth.purge-expired-artifacts');
  });

  it('purges long-expired tokens and expired enrolments but keeps live ones', async () => {
    const u = await createUser();
    const mk = (age: string, tag: string) =>
      query(
        `INSERT INTO auth_password_reset_tokens (user_id, token_hash, created_at, expires_at)
         VALUES ($1, encode(sha256($2::bytea), 'hex'), now() - $3::interval - interval '10 minutes', now() - $3::interval)`,
        [u.id, `${u.id}:${tag}`, age],
      );
    await mk('40 days', 'old');
    await mk('-20 minutes', 'live');
    await query(
      `INSERT INTO auth_mfa_enrollments (user_id, secret_enc, created_at, expires_at)
       VALUES ($1, 'v1.x.y.z', now() - interval '1 hour', now() - interval '30 minutes')`,
      [u.id],
    );
    await purgeAuthArtifactsJob.run();
    const n = await queryOne<{ n: number }>('SELECT count(*)::int AS n FROM auth_password_reset_tokens WHERE user_id = $1', [u.id]);
    expect(n!.n).toBe(1);
    expect(await queryOne('SELECT 1 FROM auth_mfa_enrollments WHERE user_id = $1', [u.id])).toBeUndefined();
  });
});
