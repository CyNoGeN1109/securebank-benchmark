import type { Queryable } from '../../../core/db.js';
import { queryOne } from '../../../core/db.js';
import { forbidden, unauthorized } from '../../../core/errors.js';
import { assertPermission, type Actor, type Permission } from '../rbac.js';

/**
 * Re-validates the acting staff member *inside* a mutation transaction.
 *
 * `req.auth.role` is loaded at the start of the request. Between that point and the moment a
 * mutation commits, a concurrent request could demote or lock the actor. Every mutation
 * therefore re-reads the actor's row with `FOR SHARE` (blocking a concurrent role/status change
 * until this transaction finishes) and re-checks the permission against the current role.
 * The returned actor carries the role as it is in the database at that moment.
 */
export async function lockActor(client: Queryable, actor: Actor, permission: Permission): Promise<Actor> {
  const row = await queryOne<{ role: Actor['role']; status: string }>(
    'SELECT role, status FROM users WHERE id = $1 FOR SHARE',
    [actor.id],
    client,
  );
  if (!row || row.status !== 'active') throw unauthorized();
  if (row.role !== actor.role) throw forbidden('Your role changed; please sign in again');
  const current: Actor = { ...actor, role: row.role };
  assertPermission(current, permission);
  return current;
}
