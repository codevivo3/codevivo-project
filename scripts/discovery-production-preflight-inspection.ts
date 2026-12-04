import {
  assessProductionMigrationHistory,
  ProductionPreflightError,
  type ProductionInspectionRole,
  PRODUCTION_TARGET,
} from './discovery-production-preflight-core';

const applicationRoles = [
  'codevivo_discovery_migration', 'codevivo_discovery_admin',
  'codevivo_discovery_runtime', 'codevivo_contact_runtime',
];
const roles = [PRODUCTION_TARGET.role, ...applicationRoles];
const objectOwner = applicationRoles[0];

const tables = [
  ['discovery.invitations', 1], ['discovery.sessions', 1],
  ['discovery.project_briefs', 1], ['discovery.notification_outbox', 1],
  ['contact.contacts', 2], ['contact.inquiries', 2],
  ['contact.privacy_notice_versions', 2], ['contact.notification_outbox', 2],
  ['discovery.invitation_inquiry_links', 3],
] as const;
const ledger = 'discovery.schema_migrations';
const functions = [
  ['discovery.set_updated_at()', 1], ['discovery.prevent_revoked_invitation_update()', 1],
  ['discovery.prevent_submitted_brief_update()', 1], ['contact.set_updated_at()', 2],
  ['contact.prevent_inquiry_update()', 2], ['contact.prevent_sent_outbox_update()', 2],
  ['discovery.submit_project_brief(bytea,bigint,uuid,bytea,jsonb,character varying,text,text,uuid)', 4],
  ['discovery.claim_notification_events(integer,timestamp with time zone,integer)', 4],
  ['discovery.mark_notification_delivered(uuid,integer,text)', 4],
  ['discovery.mark_notification_failed(uuid,integer,text,timestamp with time zone)', 4],
  ['discovery.suppress_notification_event(text,text)', 5],
] as const;

export interface ProductionInspectionClient {
  connect(): Promise<void>;
  query<T extends Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
}

const aclRoles = `SELECT oid, rolname::text AS name
  FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])`;

// The report contains fixed labels, catalog OIDs, booleans and privilege names.
// Unrecognized identifiers, ACL text, SQL definitions and settings are omitted.
const roleSql = `
  WITH inspected AS (${aclRoles})
  SELECT name, rolcanlogin AS login, rolinherit AS inherit, rolsuper AS superuser,
    rolcreatedb AS create_db, rolcreaterole AS create_role,
    rolreplication AS replication, rolbypassrls AS bypass_rls,
    ARRAY(SELECT privilege FROM unnest(ARRAY['CONNECT','CREATE','TEMPORARY']) AS p(privilege)
      WHERE has_database_privilege(r.oid, current_database(), privilege)
      ORDER BY privilege) AS database_grants,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'role', CASE WHEN g.rolname = ANY($1::text[]) THEN g.rolname::text ELSE 'other-role' END,
      'oid', g.oid, 'direct', EXISTS (
        SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid AND m.roleid = g.oid),
      'inherit', pg_has_role(r.oid, g.oid, 'USAGE'),
      'setRole', pg_has_role(r.oid, g.oid, 'SET'),
      'directAdmin', EXISTS (
        SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid AND m.roleid = g.oid AND m.admin_option)
    ) ORDER BY g.oid), '[]'::jsonb) FROM pg_roles g
      WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'MEMBER')
      -- pg_database_owner is derived from database ownership. Its implicit
      -- membership can appear after role DDL refreshes the session role cache.
      -- The database owner's identity and effective privileges are still
      -- fingerprinted. Preserve any unexpected explicit membership evidence.
      AND (g.rolname <> 'pg_database_owner' OR EXISTS (
        SELECT 1 FROM pg_auth_members m WHERE m.roleid = g.oid OR m.member = g.oid
      ))) AS memberships
  FROM inspected JOIN pg_roles r USING (oid) ORDER BY name
`;

const objectSql = `
  WITH inspected AS (${aclRoles}),
  namespaces AS (
    SELECT n.* FROM pg_namespace n WHERE nspname IN ('discovery','contact','public')
  ),
  objects AS (
    SELECT d.oid, 'database' AS kind, current_database()::text AS name, d.datdba AS owner,
      COALESCE(d.datacl, acldefault('d', d.datdba)) AS acl
    FROM pg_database d WHERE d.datname = current_database()
    UNION ALL
    SELECT n.oid, 'schema', n.nspname::text, n.nspowner, COALESCE(n.nspacl, acldefault('n', n.nspowner))
    FROM namespaces n
    UNION ALL
    SELECT c.oid, 'relation', CASE WHEN n.nspname || '.' || c.relname = ANY($2::text[])
        THEN n.nspname || '.' || c.relname ELSE n.nspname || '.<unexpected>' END,
      c.relowner, COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner))
    FROM pg_class c JOIN namespaces n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f','S','c')
    UNION ALL
    SELECT p.oid, 'function', COALESCE(expected.signature, n.nspname || '.<unexpected>'),
      p.proowner, COALESCE(p.proacl, acldefault('f', p.proowner))
    FROM pg_proc p JOIN namespaces n ON n.oid = p.pronamespace
    LEFT JOIN unnest($3::text[]) AS expected(signature) ON to_regprocedure(expected.signature) = p.oid
  )
  SELECT o.oid, o.kind, o.name,
    CASE WHEN owner.rolname = ANY($1::text[]) OR owner.rolname = 'pg_database_owner'
      THEN owner.rolname::text ELSE 'other-role' END AS owner,
    o.owner AS owner_oid,
    ARRAY(SELECT privilege_type FROM aclexplode(o.acl) WHERE grantee = 0 ORDER BY privilege_type) AS public_grants,
    (SELECT count(*)::int FROM aclexplode(o.acl) a WHERE a.grantee <> 0 AND a.grantee <> o.owner
      AND NOT EXISTS (SELECT 1 FROM inspected i WHERE i.oid = a.grantee)) AS other_grants,
    COALESCE((SELECT jsonb_object_agg(i.name, ARRAY(
      SELECT privilege FROM unnest(CASE o.kind
        WHEN 'database' THEN ARRAY['CONNECT','CREATE','TEMPORARY']
        WHEN 'schema' THEN ARRAY['USAGE','CREATE']
        WHEN 'function' THEN ARRAY['EXECUTE']
        ELSE CASE WHEN c.relkind = 'S' THEN ARRAY['SELECT','UPDATE','USAGE']
          ELSE ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] END
      END) AS p(privilege)
      WHERE CASE o.kind
        WHEN 'database' THEN has_database_privilege(i.oid, o.oid, privilege)
        WHEN 'schema' THEN has_schema_privilege(i.oid, o.oid, privilege)
        WHEN 'function' THEN has_function_privilege(i.oid, o.oid, privilege)
        ELSE CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(i.oid, o.oid, privilege)
          ELSE has_table_privilege(i.oid, o.oid, privilege) END
      END ORDER BY privilege
    )) FROM inspected i), '{}'::jsonb) AS effective_grants,
    c.relkind AS relation_kind, c.relrowsecurity AS row_security,
    EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhparent = c.oid OR i.inhrelid = c.oid) AS inheritance,
    p.prosecdef AS security_definer,
    ('search_path=pg_catalog' = ANY(COALESCE(p.proconfig, ARRAY[]::text[]))) AS pinned_search_path,
    CASE WHEN p.oid IS NOT NULL THEN COALESCE(cardinality(p.proconfig), 0) END AS function_settings,
    CASE WHEN c.oid IS NOT NULL THEN
      ARRAY(SELECT CASE WHEN t.tgname::text = ANY($4::text[]) THEN t.tgname::text ELSE '<unexpected>' END
        FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal AND t.tgenabled IN ('O','A')
        ORDER BY t.tgname)
    END AS enabled_triggers
  FROM objects o
  JOIN pg_roles owner ON owner.oid = o.owner
  LEFT JOIN pg_class c ON o.kind = 'relation' AND c.oid = o.oid
  LEFT JOIN pg_proc p ON o.kind = 'function' AND p.oid = o.oid
  ORDER BY o.kind, o.name, o.oid
`;

const columnSql = `
  WITH inspected AS (${aclRoles}),
  names AS (
    SELECT c.oid, input.name
    FROM unnest($2::text[]) AS input(name) JOIN pg_class c ON c.oid = to_regclass(input.name)
    WHERE c.relkind IN ('r','p')
  )
  SELECT names.name AS relation, a.attnum AS position,
    CASE WHEN a.attname::text = ANY($3::text[]) THEN a.attname::text ELSE '<other-column>' END AS column,
    CASE a.atttypid WHEN 'text'::regtype THEN 'text' WHEN 'varchar'::regtype THEN 'varchar'
      WHEN 'timestamptz'::regtype THEN 'timestamptz' ELSE '<other-type>' END AS column_type,
    ARRAY(SELECT privilege_type FROM aclexplode(a.attacl) WHERE grantee = 0 ORDER BY privilege_type) AS public_grants,
    (SELECT count(*)::int FROM aclexplode(a.attacl) x WHERE x.grantee <> 0
      AND NOT EXISTS (SELECT 1 FROM inspected i WHERE i.oid = x.grantee)) AS other_grants,
    COALESCE((SELECT jsonb_object_agg(i.name, ARRAY(
      SELECT privilege FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) AS p(privilege)
      WHERE has_column_privilege(i.oid, names.oid, a.attnum, privilege) ORDER BY privilege
    )) FROM inspected i), '{}'::jsonb) AS effective_grants
  FROM names JOIN pg_attribute a ON a.attrelid = names.oid
  WHERE a.attnum > 0 AND NOT a.attisdropped
  ORDER BY names.name, a.attnum
`;

const triggersByTable = {
  'discovery.invitations': ['invitations_updated_at', 'invitations_revocation_final'],
  'discovery.project_briefs': ['project_briefs_updated_at', 'project_briefs_submission_immutable'],
  'discovery.notification_outbox': ['notification_outbox_updated_at'],
  'contact.privacy_notice_versions': ['privacy_notice_versions_updated_at'],
  'contact.contacts': ['contacts_updated_at'],
  'contact.inquiries': ['inquiries_immutable'],
  'contact.notification_outbox': ['contact_outbox_updated_at', 'contact_outbox_sent_final'],
};
const reportedColumns = [
  'version', 'checksum', 'applied_at', 'state', 'submitted_at', 'submission_reference',
  'submission_idempotency_id', 'submission_payload_hash', 'answers', 'editing_state',
  'revision', 'delivery_status', 'attempt_count', 'last_attempt_at', 'next_attempt_at',
  'delivered_at', 'last_error', 'provider_message_id', 'suppressed_at', 'suppression_reason',
  'suppressed_by_role', 'retention_review_at',
];
type ObjectRow = {
  kind: string; name: string; owner: string; relation_kind: string | null;
  public_grants: string[]; other_grants: number; row_security: boolean | null; inheritance: boolean;
  security_definer: boolean | null; pinned_search_path: boolean; function_settings: number | null;
  effective_grants: Record<string, string[]>; enabled_triggers: string[] | null;
};

type RoleRow = {
  name: string; login: boolean; inherit: boolean; superuser: boolean; create_db: boolean; create_role: boolean;
  replication: boolean; bypass_rls: boolean;
  memberships: Array<{ role: string; inherit: boolean; setRole: boolean; directAdmin: boolean }>;
  database_grants: string[];
};

export async function inspectProductionSnapshot(
  client: ProductionInspectionClient,
  role: ProductionInspectionRole,
  mode: 'on' | 'off',
  database: string = PRODUCTION_TARGET.database,
  includeContact0006 = false,
) {
  const inspectedFunctions = includeContact0006
    ? [...functions, ['contact.clear_stale_contact_name_parts()', 6] as const]
    : functions;
  const inspectedTriggers: Readonly<Record<string, readonly string[]>> = includeContact0006
    ? { ...triggersByTable, 'contact.contacts': [...triggersByTable['contact.contacts'], 'contacts_clear_stale_name_parts'] }
    : triggersByTable;
  const inspectedColumns = includeContact0006
    ? [...reportedColumns, 'first_name', 'last_name', 'submitted_first_name', 'submitted_last_name']
    : reportedColumns;
  const identity = await client.query<{
    database: string; role: string; login: string; read_only: string; isolation: string; version: number;
  }>(`SELECT current_database() AS database, current_user AS role, session_user AS login,
    current_setting('transaction_read_only') AS read_only,
    current_setting('transaction_isolation') AS isolation,
    current_setting('server_version_num')::int AS version`);
  const row = identity.rows[0];
  if (identity.rows.length !== 1 || row?.database !== database
    || row.role !== role || row.login !== role
    || row.read_only !== mode || row.isolation !== 'repeatable read'
    || !Number.isInteger(row.version) || Math.floor(row.version / 10_000) !== PRODUCTION_TARGET.major) {
    throw new ProductionPreflightError('connectedIdentity');
  }

  const tableNames = [...tables.map(([name]) => name), ledger];
  const roleEvidence = (await client.query<RoleRow>(roleSql, [roles])).rows;
  const objects = (await client.query<ObjectRow>(
    objectSql, [roles, tableNames, inspectedFunctions.map(([name]) => name), Object.values(inspectedTriggers).flat()],
  )).rows;
  const columns = (await client.query<{
    relation: string; column: string; column_type: string; public_grants: string[]; other_grants: number;
    effective_grants: Record<string, string[]>;
  }>(
    columnSql, [roles, tableNames, inspectedColumns],
  )).rows;
  const unrecognizedNamespaces = (await client.query<{ count: number }>(`
    SELECT count(*)::int AS count FROM pg_namespace
    WHERE nspname NOT IN ('discovery','contact','public','information_schema')
      AND left(nspname, 3) <> 'pg_'
  `)).rows[0]?.count;
  const ledgerObject = objects.find((object) => object.name === ledger);
  const canCount = (object: ObjectRow) => object.relation_kind === 'r'
    && object.row_security === false && !object.inheritance
    && object.effective_grants[role]?.includes('SELECT')
    && objects.find((schema) => schema.name === object.name.split('.')[0] && schema.kind === 'schema')
      ?.effective_grants[role]?.includes('USAGE');
  const ledgerColumns = columns.filter((column) => column.relation === ledger);
  if (ledgerObject && (!canCount(ledgerObject) || ledgerColumns.length !== 3
    || ![['version','text'], ['checksum','text'], ['applied_at','timestamptz']]
      .every(([name, type]) => ledgerColumns.some((c) => c.column === name && c.column_type === type)))) {
    throw new ProductionPreflightError('ledger');
  }
  const history = assessProductionMigrationHistory(ledgerObject
    ? (await client.query<{ version: string; checksum: string; applied_at: unknown }>(
      'SELECT version, checksum, applied_at FROM ONLY discovery.schema_migrations ORDER BY version LIMIT 7',
    )).rows : null, includeContact0006);
  const counts: Array<{
    table: string; status: 'absent' | 'counted' | 'unverified'; total?: string; submitted?: string;
  }> = [];
  for (const [name] of tables) {
    const object = objects.find((item) => item.name === name);
    if (!object) {
      counts.push({ table: name, status: 'absent' });
    } else if (canCount(object)) {
      // Only fixed, version-controlled relation names can form these queries.
      const stateColumn = name === 'discovery.project_briefs'
        && columns.some((column) => column.relation === name && column.column === 'state'
          && column.column_type === 'varchar');
      const count = (await client.query<{ total: string; submitted?: string }>(
        `SELECT count(*)::text AS total${stateColumn
          ? ", (count(*) FILTER (WHERE state = 'submitted'))::text AS submitted" : ''}
        FROM ONLY ${name}`,
      )).rows[0];
      if (!count || !/^\d+$/u.test(count.total)
        || (stateColumn && !/^\d+$/u.test(count.submitted ?? ''))) {
        throw new ProductionPreflightError('sql');
      }
      counts.push({ table: name, status: 'counted', total: count.total, submitted: count.submitted });
    } else {
      counts.push({ table: name, status: 'unverified' });
    }
  }

  const applied = history.applied.length;
  const missingRoles = applicationRoles.filter((role) => !roleEvidence.some(({ name }) => name === role));
  const missingSchemas = ['discovery','contact'].filter((name) =>
    !objects.some((object) => object.kind === 'schema' && object.name === name));
  const applicationObjects = objects.filter((object) => object.name === 'discovery'
    || object.name === 'contact' || /^(discovery|contact)\./u.test(object.name));
  const ordinaryDrift = [...tables, ...inspectedFunctions].filter(([name, since]) => {
    const matches = applicationObjects.filter((object) => object.name === name);
    return matches.length !== (applied >= since ? 1 : 0)
      || (matches[0]?.kind === 'relation' && matches[0].relation_kind !== 'r');
  }).map(([name]) => name);
  const unsafeOwnership = applicationObjects.some((object) => object.owner !== objectOwner);
  const unsafeRoles = roleEvidence.filter((role) => applicationRoles.includes(role.name)
    && (!role.login || role.superuser || role.create_db || role.create_role || role.replication
      || role.bypass_rls || role.database_grants.includes('CREATE')
      || role.memberships.some((membership) => membership.inherit || membership.setRole || membership.directAdmin)))
    .map((role) => role.name);
  const unexpectedApplicationAcl = applicationObjects.some((object) =>
    object.public_grants.length > 0 || object.other_grants > 0)
    || columns.some((column) => column.public_grants.length > 0 || column.other_grants > 0);
  const [migrationRole, adminRole, runtimeRole, contactRole] = applicationRoles;
  const hasGrant = (object: Pick<ObjectRow, 'effective_grants'> | undefined, role: string, grant: string) =>
    object?.effective_grants[role]?.includes(grant) === true;
  const runtimeIsolationDrift = applicationObjects.some((object) =>
    ((object.name === 'contact' || object.name.startsWith('contact.'))
      && (object.effective_grants[runtimeRole]?.length ?? 0) > 0)
    || ((object.name === 'discovery' || object.name.startsWith('discovery.'))
      && (object.effective_grants[contactRole]?.length ?? 0) > 0)
    || (object.kind === 'schema' && [adminRole, runtimeRole, contactRole]
      .some((role) => hasGrant(object, role, 'CREATE'))));
  const outbox = applicationObjects.find(({ name }) => name === 'discovery.notification_outbox');
  const writeBoundaryDrift = (applied >= 4
    && (hasGrant(outbox, runtimeRole, 'INSERT')
      || columns.some((column) => (column.relation === 'discovery.notification_outbox'
        && (hasGrant(column, runtimeRole, 'INSERT') || hasGrant(column, runtimeRole, 'UPDATE')))
        || (column.relation === 'discovery.project_briefs'
          && ['state','submitted_at','submission_reference','submission_idempotency_id','submission_payload_hash'].includes(column.column)
          && hasGrant(column, runtimeRole, 'UPDATE')))))
    || (applied >= 5 && (hasGrant(outbox, adminRole, 'DELETE')
      || columns.some((column) => column.relation === 'discovery.notification_outbox'
        && hasGrant(column, adminRole, 'UPDATE'))));
  const functionDrift = applicationObjects.some((object) => {
    const since = inspectedFunctions.find(([name]) => name === object.name)?.[1];
    if (!since) return false;
    if (since < 4) return object.security_definer || object.function_settings !== 0;
    if (since === 6) return object.security_definer || !object.pinned_search_path
      || object.function_settings !== 1 || !hasGrant(object, migrationRole, 'EXECUTE')
      || [adminRole, runtimeRole, contactRole].some((role) => hasGrant(object, role, 'EXECUTE'));
    const executor = since === 5 ? adminRole : runtimeRole;
    const forbidden = since === 5 ? runtimeRole : adminRole;
    return !object.security_definer || !object.pinned_search_path || object.function_settings !== 1
      || !hasGrant(object, executor, 'EXECUTE') || hasGrant(object, forbidden, 'EXECUTE')
      || !hasGrant(object, migrationRole, 'EXECUTE');
  });
  const triggerDrift = applicationObjects.some((object) => {
    if (object.kind !== 'relation') return false;
    const expected = inspectedTriggers[object.name] ?? [];
    return object.enabled_triggers?.length !== expected.length
      || expected.some((name) => !object.enabled_triggers?.includes(name));
  });
  const unexpectedObjects = objects.filter((object) => object.name.endsWith('.<unexpected>')).length;
  const drift = ordinaryDrift.length > 0 || unsafeOwnership || unsafeRoles.length > 0 || unexpectedApplicationAcl
    || runtimeIsolationDrift || writeBoundaryDrift || functionDrift || triggerDrift
    || unexpectedObjects > 0 || unrecognizedNamespaces !== 0
    || (applied > 0 && (missingSchemas.length > 0 || missingRoles.length > 0))
    || counts.some((count) => count.status === 'unverified'
      || (count.table === 'discovery.project_briefs' && count.status === 'counted' && count.submitted === undefined))
    || (applied < 4 && counts.some((count) => count.submitted !== undefined && count.submitted !== '0'));

  return {
    identity: row, roleEvidence, objects, columns, unrecognizedNamespaces, migrations: history, counts,
    assessment: {
      missingRoles, missingSchemas, ordinaryDrift, unsafeOwnership, unsafeRoles, unexpectedApplicationAcl,
      runtimeIsolationDrift, writeBoundaryDrift, functionDrift, triggerDrift, unexpectedObjects,
      bootstrap: drift ? 'review-drift-first'
        : missingRoles.length || missingSchemas.length ? 'bootstrap-candidate' : 'verify-existing-grants',
    },
  };
}

export const productionLocalTimeouts = `SET LOCAL search_path = pg_catalog;
  SET LOCAL statement_timeout = '6s';
  SET LOCAL lock_timeout = '2s';
  SET LOCAL transaction_timeout = '35s';
  SET LOCAL idle_in_transaction_session_timeout = '8s'`;

export async function inspectProductionReadOnly(
  client: ProductionInspectionClient,
  role: ProductionInspectionRole = PRODUCTION_TARGET.role,
  includeContact0006 = false,
  verify?: (client: ProductionInspectionClient, snapshot: Awaited<ReturnType<typeof inspectProductionSnapshot>>) => Promise<void>,
) {
  let began = false;
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    began = true;
    await client.query(productionLocalTimeouts);
    const snapshot = await inspectProductionSnapshot(client, role, 'on', PRODUCTION_TARGET.database, includeContact0006);
    await verify?.(client, snapshot);
    return snapshot;
  } finally {
    try {
      if (began) await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  }
}
