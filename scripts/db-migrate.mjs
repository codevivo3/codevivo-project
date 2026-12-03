import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client } from '@neondatabase/serverless';
import {
  applyRepositoryMigration, inMigrationTransaction, migrationLedgerSql, migrationLockKey,
} from './db-migration-transaction.mjs';

const connectionString = process.env.DISCOVERY_MIGRATION_DATABASE_URL;

if (!connectionString) {
  throw new Error(
    'DISCOVERY_MIGRATION_DATABASE_URL must be supplied at process launch',
  );
}

const migrationsDirectory = resolve('db', 'migrations');
const migrationFiles = (await readdir(migrationsDirectory))
  .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/u.test(file))
  .sort((left, right) => left.localeCompare(right));

if (migrationFiles.length === 0) {
  throw new Error('No database migrations were found');
}

const client = new Client({ connectionString });

await client.connect();

try {
  await client.query('SELECT pg_advisory_lock($1)', [migrationLockKey]);
  await client.query(migrationLedgerSql);

  for (const file of migrationFiles) {
    const migrationSql = await readFile(
      resolve(migrationsDirectory, file),
      'utf8',
    );
    const checksum = createHash('sha256').update(migrationSql).digest('hex');
    const existing = await client.query(
      'SELECT checksum FROM discovery.schema_migrations WHERE version = $1',
      [file],
    );

    if (existing.rows.length > 0) {
      if (existing.rows[0].checksum !== checksum) {
        throw new Error(`Applied migration checksum changed: ${file}`);
      }

      console.log(`Already applied: ${file}`);
      continue;
    }

    await inMigrationTransaction(client, () => applyRepositoryMigration(client, {
      file, checksum, sql: migrationSql,
    }));
    console.log(`Applied: ${file}`);
  }
} finally {
  await client.query('SELECT pg_advisory_unlock($1)', [migrationLockKey]);
  await client.end();
}
