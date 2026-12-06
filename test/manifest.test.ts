import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseAllDocuments } from 'yaml';
import { changes, readDocuments, specHash } from '../src/manifest.ts';

// P8.3 D2, D3, D4. The manifest is read the same way by the CLI and by the API, so these rules are tested once, here.

// The example in P8.3 D2, as the operator writes it. The Cosmos token is the field the connector reads (P8.4 D1): `token`, a secret.
const EXAMPLE = `
kind: Connection
name: cosmos_prod
role: destination
spec: { type: cosmos, base_url: https://cosmos.example.com, org: acme, token: { secret: cosmos_key } }
---
kind: Job
name: workspaces
spec:
  interval: 30m
  source: { connection: app_db, table: public.workspaces, key: [id] }
  target: { connection: cosmos_prod, table: workspaces }
`;

const docsOf = (text: string) => parseAllDocuments(text).map((d) => d.toJS());
const problemsOf = (text: string) => readDocuments(docsOf(text)).problems;

describe('the manifest (P8.3 D2)', () => {
  it('reads the example: two documents, the connection with its role and the job with its defaults', () => {
    const { docs, problems } = readDocuments(docsOf(EXAMPLE));
    assert.deepEqual(problems, []);
    assert.deepEqual(
      docs.map((d) => [d.kind, d.name]),
      [
        ['Connection', 'cosmos_prod'],
        ['Job', 'workspaces'],
      ],
    );
    const job = docs[1];
    assert.equal(job?.kind, 'Job');
    assert.equal(job?.kind === 'Job' && job.spec.batch_size, 1000);
    assert.equal(job?.kind === 'Job' && job.spec.manual, false);
  });

  it('an interval stays the text it was written as, so an export can be applied again', () => {
    const { docs } = readDocuments(docsOf(EXAMPLE));
    assert.equal(docs[1]?.kind === 'Job' && docs[1].spec.interval, '30m');
  });

  it('refuses every *_env field and names the field, the { secret } that replaces it, and the command that moves the value (D3)', () => {
    const [problem] = problemsOf(`
kind: Connection
name: app_db
role: source
spec: { type: postgres, dsn_env: SOURCE_DATABASE_URL }
`);
    assert.match(problem ?? '', /spec\.dsn_env/);
    assert.match(problem ?? '', /dsn: \{ secret: source_database_url \}/);
    assert.match(problem ?? '', /orbit secret set source_database_url --from-env SOURCE_DATABASE_URL/);
  });

  it('an *_env field is refused wherever it sits, including inside a job', () => {
    assert.ok(problemsOf(`kind: Job\nname: j\nspec: { source: { connection: a, token_env: T }, target: { connection: b } }`).length > 0);
  });

  it('a connection names a source or a destination type from the connector registries', () => {
    assert.match(problemsOf(`kind: Connection\nname: c\nrole: source\nspec: { type: cosmos }`).join(), /spec\.type: unknown source type 'cosmos'/);
    assert.match(problemsOf(`kind: Connection\nname: c\nrole: destination\nspec: { type: postgres }`).join(), /unknown destination type 'postgres'/);
    assert.deepEqual(problemsOf(`kind: Connection\nname: c\nrole: destination\nspec: { type: cosmos }`), []);
  });

  it('a job names connections, not inline blocks; interval and schedule are one choice; a manual job has neither', () => {
    assert.ok(problemsOf(`kind: Job\nname: j\nspec: { source: { type: postgres }, target: { connection: b } }`).length > 0);
    assert.ok(problemsOf(`kind: Job\nname: j\nspec: { interval: 5m, schedule: "0 * * * *", source: { connection: a }, target: { connection: b } }`).length > 0);
    assert.ok(problemsOf(`kind: Job\nname: j\nspec: { manual: true, interval: 5m, source: { connection: a }, target: { connection: b } }`).length > 0);
    assert.deepEqual(problemsOf(`kind: Job\nname: j\nspec: { manual: true, source: { connection: a }, target: { connection: b } }`), []);
  });

  it('a duration must be a number and a unit, as in the job file', () => {
    assert.ok(problemsOf(`kind: Job\nname: j\nspec: { interval: 5 minutes, source: { connection: a }, target: { connection: b } }`).length > 0);
  });

  it('an integration holds its client secret as a reference, and may not be shared with the tenant unless it says so (P8.7 D2)', () => {
    assert.deepEqual(
      problemsOf(`kind: Integration\nname: g\nspec: { provider: google, client_id: x.apps, client_secret: { secret: google_client } }`),
      [],
    );
    assert.ok(problemsOf(`kind: Integration\nname: g\nspec: { provider: google, client_id: x, client_secret: plain-value }`).length > 0);
    const [doc] = readDocuments(docsOf(`kind: Integration\nname: g\nspec: { provider: google, client_id: x, client_secret: { secret: s } }`)).docs;
    assert.equal(doc?.kind === 'Integration' && doc.spec.allow_tenant_shared, false);
    assert.deepEqual(
      problemsOf(`kind: Integration\nname: g\nspec: { provider: google, client_id: x, client_secret: { secret: s }, allow_tenant_shared: true }`),
      [],
    );
  });

  it('an integration has no broker mode: the withdrawn P8.7 pass 1 is refused as an unknown key', () => {
    assert.match(
      problemsOf(`kind: Integration\nname: g\nspec: { provider: google, mode: brokered, client_id: x, client_secret: { secret: s } }`).join(),
      /mode/,
    );
  });

  it('a name given twice is a problem, and so is a kind that does not exist', () => {
    assert.match(problemsOf(EXAMPLE + '\n---\n' + EXAMPLE.split('---')[1]).join(), /Job\/workspaces is given more than once/);
    assert.ok(problemsOf('kind: Widget\nname: w\nspec: {}').length > 0);
  });
});

describe('the spec hash and the diff (P8.3 D4)', () => {
  it('a spec hashes the same whatever order its keys are written in', () => {
    const a = { spec: { interval: '30m', source: { connection: 'a', table: 't' } } };
    const b = { spec: { source: { table: 't', connection: 'a' }, interval: '30m' } };
    assert.equal(specHash(a), specHash(b));
    assert.notEqual(specHash(a), specHash({ spec: { interval: '1h', source: { connection: 'a', table: 't' } } }));
  });

  it('the diff names each changed field by its path, and a field that is only on one side', () => {
    assert.deepEqual(changes({ spec: { interval: '30m', a: { b: 1 } } }, { spec: { interval: '1h', a: { b: 1 }, c: 2 } }), [
      { path: 'spec.c', from: undefined, to: 2 },
      { path: 'spec.interval', from: '30m', to: '1h' },
    ]);
    assert.deepEqual(changes({ role: 'source', spec: {} }, { role: 'source', spec: {} }), []);
  });
});
