// Only an empty, randomly named database on a local test instance.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { demo } from '../examples/first-article.ts';
import type { Rows } from '../build/first-article/contract.ts';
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
  execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-d', db], {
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
} finally {
  execFileSync('dropdb', [db], { env });
}
