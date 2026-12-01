# Source libraries for Postgres and S3

Status: **DRAFT** (2026-11-27, pass 2). Research note, not a decision. From documented behaviour; no local probe yet. Versions pinned at program time.

## Postgres (`pg`)

| Fact | Why it matters |
|------|----------------|
| `timestamptz`/`timestamp`/`date` parse to JS `Date` by default (millisecond precision); `int8` and `numeric` come back as strings. | Postgres stores microseconds. Override with `types.setTypeParser` (OIDs 1184, 1114, 1082, 1700, 20) to keep text, and read the cursor as `<w>::text` (P2.1 D1). |
| `connectionString` `sslmode` is parsed by `pg-connection-string`; recent versions treat `require`/`prefer`/`verify-ca` like `verify-full` unless `uselibpqcompat=true`. | **To verify** on the pinned version: a cloud DSN with `sslmode=require` may need its CA. Orbit still passes the DSN unchanged. |
| `now()` is the transaction start time. | A long transaction can commit rows behind the watermark; P2.1 D1 lag. |

## S3 (`@aws-sdk/client-s3`)

| Fact | Why it matters |
|------|----------------|
| `ListObjectsV2` is paginated and lexicographic; S3 listing is strongly consistent. | Full listing each run finds late-arriving keys (P2.2 D1). |
| `GetObject` `Body` is a Node stream; `IfMatch` returns 412 if the ETag changed. | Resume safety (P2.2 D2). Multipart ETags are not MD5s but still change on rewrite. |
| The SDK does not gunzip. | `zlib.createGunzip()` on `.gz` keys; `readline` for JSONL, `csv-parse` stream for CSV. |
| Default credential chain: env, profile, SSO, ECS task role, instance profile. `endpoint` + `forcePathStyle` work for MinIO/R2. | No secrets in config (P2.2 D4). |
