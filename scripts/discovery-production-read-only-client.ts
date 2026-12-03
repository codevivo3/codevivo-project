import { Client } from '@neondatabase/serverless';
import { readKeychainSecret } from './discovery-keychain';
import {
  ProductionPreflightError, validateProductionDirectUrl,
} from './discovery-production-preflight-core';

export const productionReadOnlyDependencies = {
  readSecret: readKeychainSecret,
  fetcher: ((...args: Parameters<typeof fetch>) => {
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new ProductionPreflightError('metadata');
    }
    return fetch(...args);
  }) satisfies typeof fetch,
};

export function productionReadOnlyClient(
  connection: Omit<ReturnType<typeof validateProductionDirectUrl>, 'host' | 'database'> & {
    host: string; database: string;
  },
) {
  const client = new Client({
    ...connection,
    application_name: 'codevivo-discovery-production-preflight',
    options: '-c default_transaction_read_only=on -c search_path=pg_catalog',
    connectionTimeoutMillis: 8_000,
    query_timeout: 8_000,
  });
  client.neonConfig.wsProxy = () => `${connection.host}/v2`;
  client.neonConfig.useSecureWebSocket = true;
  client.neonConfig.pipelineConnect = false;
  client.on('error', () => {
    // Driver diagnostics may contain sensitive details.
    process.exitCode = 1;
  });
  return client;
}
