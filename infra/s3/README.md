# s3

The encrypted files bucket, `tc-{stage}-files-{version}` (`design/DECISIONS.md` D22–D25).
Written, never applied. Devices upload and download ciphertext straight to it with
presigned URLs made by the Router Lambda (`ws-backend`, `FILES_BUCKET`); nothing in it is
public, and nothing in it can be read without a key that only ever travels in messages.

- Public access blocked; objects owned by the bucket owner; encrypted at rest (SSE-S3).
- No versioning: a deleted file must be gone, not kept as an older version (D24).
- Lifecycle: `files/` objects expire after a day (S3 rounds up to the next midnight UTC),
  for files whose receivers never all had them; the others are deleted as soon as the
  last receiver has them.
- Bucket names are global: if the name is taken, add a suffix here and in
  `ws-backend/samconfig.dev.toml` (`FilesBucket`).

```
source ~/.aws/tc && terraform init && terraform apply
```

Locally, no AWS: `npm run dev:s3` runs a local S3 (S3Proxy) for `TC_S3_ENDPOINT`; see
`ws-backend/README.md`.
