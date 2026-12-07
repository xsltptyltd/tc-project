# infra

Terraform for tc. One stack per directory, state in S3 (`tc-tfstates-us-west-2`, one key per
stack). The API Gateway is **not** here: there is one API, the websocket, answered by
ws-backend's Lambdas — SAM, in `ws-backend/` (`design/DECISIONS.md` D7).

| Directory | What | State |
|---|---|---|
| `dynamodb/` | `tc-{stage}-{version}` single table (layout: `design/DECISIONS.md` D16) | written, never applied |
| `s3/` | encrypted files bucket `tc-{stage}-files-{version}` (D22–D25) | written, never applied |

Terraform is applied by hand by the maintainer.
