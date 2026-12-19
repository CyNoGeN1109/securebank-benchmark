-- Single-row pointer to the head of the audit hash chain. Writers lock this row (FOR UPDATE)
-- before reading the previous hash, so concurrent writers are strictly serialized: under
-- READ COMMITTED they wait and re-read the new head; under SERIALIZABLE the loser gets 40001
-- and is retried by withTransaction. This prevents chain forks.
CREATE TABLE audit_chain_head (
  id    smallint PRIMARY KEY CHECK (id = 1),
  hash  text NOT NULL
);
INSERT INTO audit_chain_head (id, hash)
SELECT 1, COALESCE((SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1), repeat('0', 64));
