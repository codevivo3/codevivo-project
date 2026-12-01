import { readFile } from 'node:fs/promises';
import { Client } from '@neondatabase/serverless';
import { readKeychainSecret } from './discovery-keychain';
import type { SuppressionDependencies } from './discovery-suppression-preflight-core';

export const suppressionDependencies: SuppressionDependencies = {
  readSecret: readKeychainSecret,
  readMigration: (file) => readFile(`db/migrations/${file}`),
  fetch,
  client: (connection) => {
    const client = new Client({
      ...connection,
      port: 5432,
      ssl: { rejectUnauthorized: true },
      options: '',
      connectionTimeoutMillis: 10_000,
      query_timeout: 15_000,
    });
    client.on('error', () => {
      // The guard reports sanitized operation failures.
    });
    return client;
  },
};
