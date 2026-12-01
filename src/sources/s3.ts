import { GetObjectCommand, ListObjectsV2Command, paginateListObjectsV2, S3Client } from '@aws-sdk/client-s3';
import { parse } from 'csv-parse';
import { createInterface } from 'node:readline';
import { pipeline, Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { z } from 'zod';
import type { Format, Job, S3Config } from '../config.ts';
import { OrbitError, safeJson } from '../error.ts';
import { storedCursor } from '../state.ts';
import type { Json, Row, Source } from '../source.ts';

// P2.2. Each run lists the whole prefix, then reads every object whose key+ETag is not in `done`,
// in key order, one object at a time. The cursor is { done: {key: etag}, current: {key, etag, records} | null }.

// Records in file order. `null` is a record that is not a JSON object (JSONL): rejected, but still counted.
type Records = AsyncIterable<Row | null>;
// `strings`: every value arrives as a string, so the mapper types it from /describe (P2.3 D2).
type Reader = { extensions: string[]; strings: boolean; records: (input: Readable, cfg: S3Config) => Records };

const jsonRow = z.record(z.string(), z.unknown());

async function* jsonlRecords(input: Readable): Records {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line.trim() !== '') yield jsonRow.safeParse(safeJson(line)).data ?? null;
  }
}

// `pipeline` forwards a failed input to the parser, so a corrupt file fails the run instead of hanging it.
const csvRecords = (input: Readable, delimiter: string): Records =>
  pipeline(input, parse({ columns: true, delimiter, bom: true, skip_empty_lines: true }), () => {});

// One entry per format (P2.2 D3). `satisfies` makes a missing reader a compile error.
const readers = {
  jsonl: { extensions: ['.jsonl', '.ndjson'], strings: false, records: (input) => jsonlRecords(input) },
  csv: { extensions: ['.csv'], strings: true, records: (input, cfg) => csvRecords(input, cfg.delimiter ?? ',') },
} satisfies Record<Format, Reader>;

export const readsStrings = (cfg: S3Config): boolean => readers[cfg.format].strings;

const GZ = '.gz';
// The format a key belongs to, if any. The `.gz` suffix is optional on every format (D1).
const formatOf = (key: string): Format | undefined => {
  const base = key.endsWith(GZ) ? key.slice(0, -GZ.length) : key;
  return (Object.keys(readers) as Format[]).find((f) => readers[f].extensions.some((ext) => base.endsWith(ext)));
};

const current = z.object({ key: z.string(), etag: z.string(), records: z.number().int().nonnegative() });
const cursorShape = z.object({ done: z.record(z.string(), z.string()), current: current.nullable() });
type Cursor = z.output<typeof cursorShape>;

const httpStatus = z.object({ $metadata: z.object({ httpStatusCode: z.number().optional() }) });
const statusOf = (e: unknown) => httpStatus.safeParse(e).data?.$metadata.httpStatusCode;

const sourceError = (e: unknown): OrbitError =>
  e instanceof OrbitError
    ? e
    : new OrbitError('source', e instanceof Error ? e.message : String(e), {
        cause: e,
        details: { code: (e as { name?: string } | undefined)?.name },
      });

export function s3Source(job: Job, cfg: S3Config): Source {
  // Credentials: the SDK's default chain only. Nothing secret is read from the config (D4).
  const newClient = () =>
    new S3Client({ region: cfg.region, endpoint: cfg.endpoint, forcePathStyle: cfg.force_path_style });

  // Every matching key with its ETag, in the order S3 lists them (UTF-8 key order).
  async function listed(s3: S3Client): Promise<{ key: string; etag: string }[]> {
    const objects: { key: string; etag: string }[] = [];
    for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket: cfg.bucket, Prefix: cfg.prefix })) {
      for (const o of page.Contents ?? []) {
        if (o.Key !== undefined && o.ETag !== undefined && formatOf(o.Key) === cfg.format) {
          objects.push({ key: o.Key, etag: o.ETag });
        }
      }
    }
    return objects;
  }

  // The object's bytes and the ETag of the version actually read. undefined: deleted since the listing (ignored).
  async function open(s3: S3Client, key: string, ifMatch?: string): Promise<{ etag: string; body: Readable } | undefined> {
    try {
      const out = await s3.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key, IfMatch: ifMatch }));
      if (!(out.Body instanceof Readable) || out.ETag === undefined) {
        throw new OrbitError('source', `s3://${cfg.bucket}/${key} returned no body or ETag`);
      }
      return { etag: out.ETag, body: out.Body };
    } catch (e) {
      if (statusOf(e) === 404) return undefined;
      throw e;
    }
  }

  // Resume (D2) only over the same bytes: IfMatch the stored ETag. A replaced object (412) restarts from record 0.
  async function openAt(s3: S3Client, key: string, resume?: NonNullable<Cursor['current']>) {
    if (resume) {
      try {
        const obj = await open(s3, key, resume.etag);
        return obj && { obj, skip: resume.records };
      } catch (e) {
        if (statusOf(e) !== 412) throw e;
      }
    }
    const obj = await open(s3, key);
    return obj && { obj, skip: 0 };
  }

  return {
    async *batches(after) {
      const s3 = newClient();
      try {
        const stored: Cursor = after === null ? { done: {}, current: null } : storedCursor(cursorShape, job, after);
        const done = new Map(Object.entries(stored.done));
        const snapshot = (now: Cursor['current']): Json => ({ done: Object.fromEntries(done), current: now });

        for (const { key, etag } of await listed(s3)) {
          if (done.get(key) === etag) continue;
          const resume = stored.current?.key === key && stored.current.etag === etag ? stored.current : undefined;
          const opened = await openAt(s3, key, resume);
          if (!opened) continue;

          const { obj, skip } = opened;
          const input = key.endsWith(GZ) ? pipeline(obj.body, createGunzip(), () => {}) : obj.body;
          let rows: Row[] = [];
          let refs: string[] = [];
          let records = 0;
          try {
            for await (const row of readers[cfg.format].records(input, cfg)) {
              records++;
              if (records <= skip) continue; // already sent before the crash; rejected records count too
              if (row) {
                rows.push(row);
                refs.push(`${key}#${records}`);
              }
              if (rows.length === job.batch_size) {
                yield { rows, refs, cursorAfter: snapshot({ key, etag: obj.etag, records }) };
                rows = [];
                refs = [];
              }
            }
          } finally {
            input.destroy();
          }
          // The object is done when its last batch is acknowledged. An empty object yields an empty batch.
          done.set(key, obj.etag);
          yield { rows, refs, cursorAfter: snapshot(null) };
        }
      } catch (e) {
        throw sourceError(e);
      } finally {
        s3.destroy();
      }
    },

    // `orbit check`: one page of the listing proves the bucket, prefix and credentials work.
    async check() {
      const s3 = newClient();
      try {
        await s3.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: cfg.prefix, MaxKeys: 1 }));
        return null;
      } catch (e) {
        throw sourceError(e);
      } finally {
        s3.destroy();
      }
    },
  };
}
