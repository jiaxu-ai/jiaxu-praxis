// Only an empty, randomly named database on a local test instance.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { demo } from '../examples/first-article.ts';
import type { Rows } from '../build/first-article/contract.ts';
import { instantToUs, preview, normalizeRow } from '@jiaxu/modeling';
import { compile, readModel } from '@jiaxu/modeling/compiler';

const db = 'model_test_' + randomUUID().replaceAll('-', '');
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PGHOST: '127.0.0.1',
  PGHOSTADDR: '127.0.0.1',
  PGDATABASE: 'postgres',
};
delete env.PGSERVICE;
const source = readFileSync('examples/first-article.model.ts', 'utf8');
const sql = (query: string) =>
  execFileSync('psql', ['-XAtq', '-v', 'ON_ERROR_STOP=1', '-d', db], {
    env,
    stdio: 'pipe',
    input: query,
    encoding: 'utf8',
  }).trim();
execFileSync('createdb', ['--template=template0', db], { env });
try {
  sql(compile(source).sql);
  console.log('PostgreSQL', sql('SHOW server_version;'));
  sql(`
    INSERT INTO machining.specification(tenant_id,entity_id,id,revision,drawing_ref,feature,lower_um,upper_um)
    VALUES(12,3,17,'s1','DEMO-PLATE/A','D03',19990,20010);
    INSERT INTO machining.reading(tenant_id,entity_id,id,revision,specification_id,drawing_ref,feature,measured_on,measured_um,gauge_valid_at_measurement)
    VALUES(12,3,73,'r2',17,'DEMO-PLATE/A','D03','2026-12-15',20011,true);
    DO $tests$
    DECLARE
      row_to_try record;
    BEGIN
      FOR row_to_try IN SELECT * FROM (VALUES (13,3,17),(12,4,17),(12,3,18)) AS a(t,e,i) LOOP
        BEGIN
          INSERT INTO machining.reading(tenant_id,entity_id,id,revision,specification_id,drawing_ref,feature,measured_on)
          VALUES (row_to_try.t,row_to_try.e,14,'r1',row_to_try.i,'DEMO-PLATE/A','D03','2026-12-15');
          RAISE EXCEPTION 'incorrect reference accepted';
        EXCEPTION WHEN foreign_key_violation THEN NULL;
        END;
      END LOOP;
    END $tests$;
  `);
  assert.equal(sql('SELECT count(*) FROM machining.reading;'), '1');
  console.log('Valid reference accepted. Cross-tenant, cross-entity and missing references rejected.');
  const result = sql(`SELECT json_build_object('reading',r,'specification',s) FROM machining.reading r
      JOIN machining.specification s ON (r.tenant_id,r.entity_id,r.specification_id)=(s.tenant_id,s.entity_id,s.id);`);
  const { reading, specification } = JSON.parse(result) as Rows;
  assert.equal(demo(reading, specification).kind, 'propose');
  console.log('The reading from PostgreSQL produces a remeasurement proposal.');
  // Only the model changes. No hand-written ALTER statements.
  const active = readModel(source);
  const next =
    'export default ' +
    JSON.stringify({
      ...active,
      namespace: 'machining_next',
      objects: {
        ...active.objects,
        reading: { ...active.objects.reading, operation_no: { type: 'text' } },
      },
    });
  sql(compile(next).sql);
  assert.equal(
    sql(
      "SELECT table_schema FROM information_schema.columns WHERE table_schema IN ('machining','machining_next') AND table_name='reading' AND column_name='operation_no';",
    ),
    'machining_next',
  );
  console.log('TS change: operation_no generated only in the second blank schema.');

  // Both required references can be filled in one transaction. An unrelated
  // table deliberately occupies a common default name for a primary key index.
  const cyclic = {
    namespace: 'cell_demo',
    version: 1,
    objects: {
      cell: { active_job_id: { ref: 'job' } },
      cell_pkey: {},
      job: { cell_id: { ref: 'cell' } },
    },
    decisions: {},
  };
  sql(compile('export default ' + JSON.stringify(cyclic)).sql);
  sql(`
    BEGIN;
    SET CONSTRAINTS ALL DEFERRED;
    INSERT INTO cell_demo.cell VALUES (1,2,3,'c1',4);
    INSERT INTO cell_demo.job VALUES (1,2,4,'j1',3);
    COMMIT;
  `);
  assert.throws(
    () =>
      sql(`
    \\set VERBOSITY verbose
    BEGIN;
    SET CONSTRAINTS ALL DEFERRED;
    INSERT INTO cell_demo.cell VALUES (1,2,5,'c1',6);
    COMMIT;
  `),
    /23503/,
  );
  assert.equal(sql('SELECT count(*) FROM cell_demo.cell;'), '1');
  console.log('Complete cycle committed. Missing job rejected at commit.');

  const maintenance = readFileSync('examples/maintenance.model.ts', 'utf8');
  sql(compile(maintenance).sql);
  assert.equal(
    sql("SELECT count(*) FROM information_schema.tables WHERE table_schema='maintenance';"),
    '2',
  );

  // Two plants in one tenant share a specification. A job can select a slot
  // in another plant only by declaring the site explicitly. The local slot
  // still belongs to the job's own plant. SQL is concerned with integrity;
  // what a caller may observe is a separate host/runtime check.
  const scoped = {
    namespace: 'planning_demo',
    version: 1,
    shared: ['specification', 'family'],
    objects: {
      family: {},
      specification: { family_id: { ref: 'family' } },
      slot: {},
      job: {
        specification_id: { ref: 'specification', nullable: true },
        site_id: { type: 'int' },
        slot_id: { ref: 'slot', entityField: 'site_id', nullable: true },
        local_slot_id: { ref: 'slot', nullable: true },
        due: { type: 'date', nullable: true },
        sampled_at: { type: 'instant', nullable: true },
      },
    },
    decisions: { pg_review: { on: 'job' } },
  } as const;
  const scopedSource = 'export default ' + JSON.stringify(scoped);
  const generated = compile(scopedSource);
  assert.equal(JSON.parse(generated.ir).format, 2);
  sql(generated.sql);
  sql(`
    INSERT INTO planning_demo.family VALUES (7,11,'f1'), (8,12,'f2');
    INSERT INTO planning_demo.specification VALUES (7,21,'s1',11), (8,22,'s2',12);
    INSERT INTO planning_demo.slot VALUES (7,1,31,'a'),(7,2,32,'b'),(8,2,33,'c');
    INSERT INTO planning_demo.job
        (tenant_id,entity_id,id,revision,specification_id,site_id,slot_id,local_slot_id,due,sampled_at)
      VALUES (7,1,41,'r1',21,2,32,31,'2026-12-15','2026-12-15T23:59:59.999999+08:00'),
             (7,2,42,'r2',21,2,NULL,NULL,NULL,NULL),
             (7,1,43,'r3',NULL,2,NULL,NULL,NULL,NULL);
  `);
  const reject = (query: string, sqlstate: string) =>
    assert.throws(() => sql('\\set VERBOSITY verbose\n' + query), new RegExp(sqlstate));
  reject("INSERT INTO planning_demo.specification VALUES (7,23,'bad',12)", '23503');
  reject('UPDATE planning_demo.job SET specification_id=22 WHERE id=41', '23503');
  reject('UPDATE planning_demo.job SET site_id=1 WHERE id=41', '23503');
  reject('UPDATE planning_demo.job SET slot_id=33 WHERE id=41', '23503');
  reject('UPDATE planning_demo.job SET local_slot_id=32 WHERE id=41', '23503');
  reject('UPDATE planning_demo.job SET site_id=NULL WHERE id=43', '23502');
  reject('UPDATE planning_demo.job SET site_id=0 WHERE id=43', '23514');
  reject("UPDATE planning_demo.job SET revision=E'\\t' WHERE id=41", '23514');
  for (const column of ['due', 'sampled_at']) {
    for (const invalid of ['-infinity', 'infinity', '10000-01-01', '0001-01-01 BC']) {
      reject(`UPDATE planning_demo.job SET ${column}='${invalid}' WHERE id=41`, '23514');
    }
  }
  // Driver bigint decoding may return strings. JSON output preserves the
  // safe integer columns as numbers. Use UTC at the read boundary. Validate
  // incoming precision before PostgreSQL rounds beyond six fractional digits.
  const row: unknown = JSON.parse(
    sql(`
    SET TIME ZONE 'UTC';
    SELECT to_jsonb(j) FROM planning_demo.job j WHERE id=41;
  `),
  );
  const original = {
    tenant_id: 7,
    entity_id: 1,
    id: 41,
    revision: 'r1',
    specification_id: 21,
    site_id: 2,
    slot_id: 32,
    local_slot_id: 31,
    due: '2026-12-15',
    sampled_at: '2026-12-15T23:59:59.999999+08:00',
  };
  assert.deepEqual(row, { ...original, sampled_at: '2026-12-15T15:59:59.999999+00:00' });
  const boundary = instantToUs('2026-12-15T16:00:00Z');
  assert.ok(boundary !== undefined);
  const review = (subject: unknown) =>
    preview(
      scoped,
      'pg_review',
      {
        tenant_id: 7,
        entity_id: 1,
        id: 41,
        revision: 'r1',
        actor: 'demo-planner',
        namespace: scoped.namespace,
        version: scoped.version,
        decision: 'pg_review',
        modelDigest: generated.digest,
        ruleVersion: 'v1',
        expiresUs: boundary + 1_000_000,
      },
      boundary,
      { subject, links: {} },
      {
        version: 'v1',
        decide: ({ subject }, nowUs) => {
          const sampled = subject.sampled_at ? instantToUs(subject.sampled_at) : undefined;
          return {
            kind: 'answer',
            code: sampled !== undefined && sampled < nowUs ? 'before' : 'after',
            reason: 'Comparison with the shift boundary.',
          };
        },
      },
    );
  const normalized = normalizeRow(scoped, 'job', original);
  assert.equal(normalized?.sampled_at, '2026-12-15T15:59:59.999999Z');
  assert.deepEqual(normalizeRow(scoped, 'job', row), normalized);
  for (const precision of ['2026-12-15T15:59:59.9999999Z', '2026-12-15T15:59:59.999999999Z']) {
    assert.equal(normalizeRow(scoped, 'job', { ...original, sampled_at: precision }), undefined);
  }
  for (const [input, output, canonical] of [
    [
      '2026-12-15T15:59:59.000500Z',
      '2026-12-15T15:59:59.0005+00:00',
      '2026-12-15T15:59:59.000500Z',
    ],
    [
      '2026-12-15T15:59:59.000001Z',
      '2026-12-15T15:59:59.000001+00:00',
      '2026-12-15T15:59:59.000001Z',
    ],
  ] as const) {
    const value: unknown = JSON.parse(
      sql(`SET TIME ZONE 'UTC'; SELECT to_jsonb('${input}'::timestamptz);`),
    );
    assert.equal(value, output);
    assert.equal(
      normalizeRow(scoped, 'job', { ...original, sampled_at: value })?.sampled_at,
      canonical,
    );
  }
  const readBack = review(row);
  assert.equal(readBack.kind, 'answer');
  assert.equal(readBack.code, 'before');
  assert.deepEqual(readBack, review(original));
  const atBoundary = review({ ...original, sampled_at: '2026-12-15T16:00:00.000000Z' });
  assert.equal(atBoundary.kind, 'answer');
  assert.equal(atBoundary.code, 'after');
  assert.equal(review({ ...original, sampled_at: '2026-12-15T15:59:59.999999999Z' }).kind, 'deny');
  assert.equal(sql('SELECT count(*) FROM planning_demo.job;'), '3');
  assert.equal(
    sql(
      "SELECT count(*) FROM pg_indexes WHERE schemaname='planning_demo' AND tablename='job' AND indexdef LIKE '%(tenant_id, site_id, slot_id)%';",
    ),
    '1',
  );
  console.log(
    'Shared, explicit cross-plant and nullable references, date precision and JSON read-back verified.',
  );

  const inPgSchema = scopedSource.replace('planning_demo', 'pg_demo');
  assert.equal(readModel(inPgSchema).namespace, 'pg_demo');
  assert.throws(() => compile(inPgSchema), /Reserved PostgreSQL schema/);
  const systemColumn = scopedSource.replace('"sampled_at":', '"ctid":');
  assert.doesNotThrow(() => readModel(systemColumn));
  assert.throws(() => compile(systemColumn), /Reserved PostgreSQL system column/);
  assert.throws(() => compile(scopedSource.replace('planning_demo', 'n'.repeat(64))), /63 bytes/);
  assert.throws(() => compile(scopedSource.replace('"version":1', '"version":-1')), /version/i);
} finally {
  execFileSync('dropdb', [db], { env });
}
