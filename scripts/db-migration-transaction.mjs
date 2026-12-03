export const migrationLockKey = 824_011_001;

export const migrationLedgerSql = `
  CREATE TABLE IF NOT EXISTS discovery.schema_migrations (
    version text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )
`;

export async function inMigrationTransaction(client, operation, hooks = {}) {
  await client.query(hooks.begin ?? 'BEGIN');
  try {
    await operation();
    hooks.beforeCommit?.();
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      if (!hooks.onRollbackFailure) throw rollbackError;
      hooks.onRollbackFailure();
    }
    throw error;
  }
}

export async function applyRepositoryMigration(client, { file, checksum, sql }) {
  await client.query(sql);
  await client.query(
    'INSERT INTO discovery.schema_migrations (version, checksum) VALUES ($1, $2)',
    [file, checksum],
  );
}
