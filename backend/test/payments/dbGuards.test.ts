import { describe, expect, it } from 'vitest';
import { query, queryOne } from '../../src/core/db.js';
import { addPayee, external, fundedCustomer, internal } from './fixtures.js';

/** The database enforces the status machine and immutability even if application code is bypassed. */
describe('transfers table guards', () => {
  it('rejects inserting a transfer in a non-pending status', async () => {
    const { user, accounts } = await fundedCustomer([1_000n, 0n]);
    await expect(
      query(
        `INSERT INTO transfers (owner_id, kind, status, from_account_id, to_account_id, amount_minor, currency)
         VALUES ($1, 'internal', 'settled', $2, $3, 100, 'USD')`,
        [user.id, accounts[0], accounts[1]],
      ),
    ).rejects.toThrow(/pending/);
  });

  it('rejects illegal transitions', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const t = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    for (const to of ['pending', 'submitted', 'cancelled', 'failed']) {
      await expect(query(`UPDATE transfers SET status = $2 WHERE id = $1`, [t.body.id, to])).rejects.toThrow();
    }
    // Book transfers cannot be returned.
    await expect(query(`UPDATE transfers SET status = 'returned', return_code = 'R01' WHERE id = $1`, [t.body.id])).rejects.toThrow();
  });

  it('rejects external pending -> settled and changes to economic terms', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    const t = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '1.00', currency: 'USD' });
    await expect(query(`UPDATE transfers SET status = 'settled' WHERE id = $1`, [t.body.id])).rejects.toThrow(/submitted/);
    await expect(query(`UPDATE transfers SET amount_minor = 1 WHERE id = $1`, [t.body.id])).rejects.toThrow(/immutable/);
    await expect(query(`UPDATE transfers SET owner_id = owner_id WHERE id = $1`, [t.body.id])).resolves.toBeDefined();
    await expect(query(`UPDATE transfers SET ledger_tx_id = NULL WHERE id = $1`, [t.body.id])).rejects.toThrow(/immutable/);
    await expect(query(`DELETE FROM transfers WHERE id = $1`, [t.body.id])).rejects.toThrow(/cannot be deleted/);
  });

  it('enforces kind shape and self-transfer constraints', async () => {
    const { user, accounts } = await fundedCustomer([1_000n]);
    await expect(
      query(
        `INSERT INTO transfers (owner_id, kind, status, from_account_id, to_account_id, amount_minor, currency)
         VALUES ($1, 'internal', 'pending', $2, $2, 100, 'USD')`,
        [user.id, accounts[0]],
      ),
    ).rejects.toThrow();
    await expect(
      query(
        `INSERT INTO transfers (owner_id, kind, status, from_account_id, amount_minor, currency)
         VALUES ($1, 'external', 'pending', $2, 100, 'USD')`,
        [user.id, accounts[0]],
      ),
    ).rejects.toThrow();
    await expect(
      query(
        `INSERT INTO transfers (owner_id, kind, status, from_account_id, to_account_id, amount_minor, currency)
         VALUES ($1, 'internal', 'pending', $2, $2, -5, 'USD')`,
        [user.id, accounts[0]],
      ),
    ).rejects.toThrow();
  });

  it('keeps transfer history append-only', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const t = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    await expect(query(`UPDATE transfer_events SET reason = 'x' WHERE transfer_id = $1`, [t.body.id])).rejects.toThrow();
    await expect(query(`DELETE FROM transfer_events WHERE transfer_id = $1`, [t.body.id])).rejects.toThrow();
    const v = await queryOne<{ version: number }>('SELECT version FROM transfers WHERE id = $1', [t.body.id]);
    expect(v!.version).toBeGreaterThanOrEqual(2);
  });
});
