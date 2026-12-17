import { entityFields, type Field, type Model } from './model.js';

// SQL-specific restrictions apply only to names emitted by this adapter.
// Never let the standard PostgreSQL build silently truncate an identifier.
function name(value: string, kind: 'schema' | 'table' | 'column'): string {
  if (Buffer.byteLength(value) > 63) throw Error('PostgreSQL ' + kind + ' name exceeds 63 bytes: ' + value);
  if (kind === 'schema' && (value.startsWith('pg_') || ['public', 'information_schema'].includes(value)))
    throw Error('Reserved PostgreSQL schema: ' + value);
  if (kind === 'column' && ['xmin', 'xmax', 'cmin', 'cmax', 'ctid', 'tableoid'].includes(value))
    throw Error('Reserved PostgreSQL system column: ' + value);
  return '"' + value.replaceAll('"', '""') + '"';
}

const integer = (field: string, positive: boolean) =>
  field + ' BETWEEN ' + (positive ? 1 : Number.MIN_SAFE_INTEGER) + ' AND ' + Number.MAX_SAFE_INTEGER;

// Match the trim() character set used for opaque revisions, independent of
// locale. btrim(text) by itself only removes the ASCII space.
const revision = String.raw`revision text NOT NULL CHECK (btrim(revision, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF') <> '')`;

function column(field: string, f: Field, entityKey: boolean): string {
  const type =
    'ref' in f
      ? 'bigint'
      : ({ int: 'bigint', text: 'text', bool: 'boolean', date: 'date', instant: 'timestamptz' } as const)[
          f.type
        ];
  const required = f.nullable ? '' : ' NOT NULL';
  let check = '';
  if (type === 'bigint') check = integer(field, entityKey || 'ref' in f);
  if (type === 'date') check = field + " BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'";
  // Instant precision is microseconds. Do not use timestamptz(3), which rounds
  // before CHECK. PostgreSQL itself rounds beyond microseconds: reject
  // excessive precision before binding.
  if (type === 'timestamptz')
    check =
      field +
      " >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND " +
      field +
      " < TIMESTAMPTZ '10000-01-01 00:00:00+00' AND " +
      field +
      " = date_trunc('microseconds', " +
      field +
      ", 'UTC')";
  return field + ' ' + type + required + (check ? ' CHECK (' + check + ')' : '');
}

// Called only after semantic validation. The tenant never comes from a
// user-defined reference. A shared target omits only the entity component.
export function postgresSchema(model: Model): string {
  const namespace = name(model.namespace, 'schema');
  const table = (t: string) => namespace + '.' + name(t, 'table');
  const shared = new Set(model.shared);
  const primary = (t: string) => (shared.has(t) ? ['tenant_id', 'id'] : ['tenant_id', 'entity_id', 'id']);
  const statements = ['BEGIN;', 'CREATE SCHEMA ' + namespace + ';'];
  // Reserve every table name before PostgreSQL names the primary key indexes.
  const primaryKeys: string[] = [];
  const references: string[] = [];
  for (const [type, fields] of Object.entries(model.objects)) {
    const owner = table(type);
    const keys = primary(type);
    const columns = keys.map((k) => k + ' bigint NOT NULL CHECK (' + integer(k, true) + ')');
    columns.push(revision);
    const entityKeys = entityFields(fields);
    for (const [key, f] of Object.entries(fields)) {
      const field = name(key, 'column');
      columns.push(column(field, f, entityKeys.has(key)));
      if (!('ref' in f)) continue;
      const entity = f.entityField ? name(f.entityField, 'column') : 'entity_id';
      const local = shared.has(f.ref) ? ['tenant_id', field] : ['tenant_id', entity, field];
      const index = '(' + local.join(', ') + ')';
      const target = table(f.ref) + ' (' + primary(f.ref).join(', ') + ')';
      references.push(
        'ALTER TABLE ' +
          owner +
          ' ADD FOREIGN KEY ' +
          index +
          ' REFERENCES ' +
          target +
          ' DEFERRABLE INITIALLY IMMEDIATE;',
        'CREATE INDEX ON ' + owner + ' ' + index + ';',
      );
    }
    primaryKeys.push('ALTER TABLE ' + owner + ' ADD PRIMARY KEY (' + keys.join(', ') + ');');
    statements.push('CREATE TABLE ' + owner + ' (\n  ' + columns.join(',\n  ') + '\n);');
  }
  return [...statements, ...primaryKeys, ...references, 'COMMIT;', ''].join('\n');
}
