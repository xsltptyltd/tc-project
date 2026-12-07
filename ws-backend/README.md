# ws-backend

The websocket backend: an AWS SAM application (`template.yaml`) whose logic lives in
`lambdas/`.

```
lambdas/
  src/core/       the logic — auth, connections, router. No AWS imports.
  src/core/ports.ts   what the logic needs: Store, ContactStore, FileStorage, Transport,
                      clock, id generator
  src/adapters/   implementations of the ports: in-memory, and AWS (DynamoDB store +
                  API Gateway transport; written, never deployed). Any Store must filter
                  expired messages on read (D8). Table layout: DECISIONS D16.
                  Files: on S3 (s3-file-storage.ts), or the local filesystem
                  (local-file-storage.ts).
  src/handlers/   Lambda entry points, one per route; thin wrappers around core
  local/          a websocket server running the same core in memory
  test/
```

| Route | Handler | State |
|---|---|---|
| authorizer on `$connect` | `authorizer` | works: verifies the signed connection proof |
| `$connect` / `$disconnect` | `connect` / `disconnect` | written, including the AWS adapters; never run in Lambda |
| `$default` | `router` | `send` (only between contacts), `fetch`, `ack`, `unsend`, `invite`, `accept`, `remove`, `contacts`, `upload_link`, `download_link` and `file_ack` work — files on S3 (`FILES_BUCKET`), tested on a local S3 |

It is the backend's only API (`design/DECISIONS.md` D7). `$default` is the wildcard: no
route is declared per action, so every frame after connecting reaches the Router, which
reads its `action` — a new action is code in `src/core/router.ts`, not a new route.
`test/api-routes.test.ts` keeps the template so.

The sender of a message is told only that it was accepted (`design/DECISIONS.md` D14).

A message is stored, then pushed to every connection its receiver has open. A device that
was offline gets it by sending `fetch` after connecting, which `tc-client` does on its own
(D15). The device then acknowledges it and the backend deletes it (D9); anything never
acknowledged is removed by expiry, 24 hours after it was sent. Except a message sent
`lasting` — a read receipt — which has no expiry: it stays until acknowledged, or until
the two stop being contacts (D26).

Run it locally from the repository root:

```
npm run dev:server        # ws://127.0.0.1:8787, PORT to change
MESSAGE_TTL_SECONDS=1 npm run dev:server   # messages expire after a second (default 24 h)
npm test
```

Only contacts can write to each other (`design/DECISIONS.md` D19): a `send` to anyone
else is answered `not_a_contact` and nothing is stored. Either side can `remove` a
contact, for both: the backend deletes it and everything waiting between them, and tells
both sides' connected devices; others catch up by asking for their `contacts` (D21). Accepting an invitation is what
makes two devices contacts (D18). Invitations are held for 20 seconds, accepted once,
then swept; `INVITATION_TTL_SECONDS=60 npm run dev:server` changes that (1 to 300). The
backend never sees the proximity value (the CLI's room) an invitation is bound to.

Both stores keep everything — messages, connections, invitations and contacts — and pass
the same tests. On DynamoDB it is all one table (`design/DECISIONS.md` D16): a contact is
an item in each side's `DEVICE#` partition, an invitation is found by its token id, and
accepting one is a single transaction. To run the local server on the DynamoDB store
(with the in-memory stand-in for the DynamoDB client, not AWS):

```
TC_STORE=dynamodb npm run dev:server
```

## Files

Files never go through the websocket (`design/DECISIONS.md` D22). A device asks over
it for a link — `upload_link` to send contacts a file of a given size, `download_link`
for a file sent to it — and the backend makes one through `FileStorage`: signed,
expiring, to PUT or GET over plain HTTP. On AWS, S3 presigned URLs, in the bucket
`FILES_BUCKET` names (`infra/s3`, D25); in development the local server, which answers
them on its own port under `/files/` and keeps the files in `TC_FILES` (default
`./.tc-files`) — or a local S3. Files arrive encrypted; the storage only ever holds
ciphertext. An upload link takes exactly the size it was made for: a presigned S3 PUT
signs the length.

The links point at this machine (`http://127.0.0.1:8787`): right for the CLI, a browser,
and an emulator whose port is forwarded. For anything else, say where the devices reach
the server: `HOST=0.0.0.0 TC_FILES_URL=http://192.168.1.20:8787 npm run dev:server` for
a phone on the same network. The links can be used from a page in a browser too (the app
run as a web page): every answer allows any origin, since a link is all it takes to use
it anyway.

Only between contacts, and a file uploaded once can go to several (D24): each receiver
has a grant of its own, until it says it has the file (`file_ack`) — then it gets no
link for it again, while the others still can. After the last, the file is deleted at
once; otherwise it lasts as long as a message, 24 hours, then the sweeper deletes its
bytes. Links last 2 minutes: `FILE_LINK_TTL_SECONDS=300 npm run dev:server` gives five
(the most). A download link lasts 30 seconds at most, and a receiver is given 3 for one
file, no more (D27). Between CLI profiles, see `cli/README.md` (`send-file`, and `chat` receiving
files); `npm run simulate-file-exchange` sends files between five people, one offline.

The storage alone — no devices, no contacts — can be tried with `file-links`, which
signs links itself with the key in `TC_FILES/.signing-key`, as a Lambda presigns S3
links without asking S3 (the server must use the same `TC_FILES`):

```
npm run file-links -- --size $(wc -c < ./test.png)   # a new file id, its upload and download links
curl -fT ./test.png '<upload link>'                   # quoted: the links have & in them
curl -fo ./output '<download link>'
npm run file-links -- --delete <file id>
```

An expired or altered link is refused with 403; an upload of another size with 413 or
400, one that does not say its size with 411; a download of a file that is not there is
404.

### Files on S3, locally

The S3 FileStorage the Lambdas use, against a local S3 — S3Proxy, which checks signatures,
expiry, method and length as S3 does (D25). It needs Java 17 or later:

```
npm run s3:download                                   # once: the S3Proxy jar, checked against its hash
npm run dev:s3                                        # terminal 1: a local S3 on 127.0.0.1:9000
TC_S3_ENDPOINT=http://127.0.0.1:9000 npm run dev:server   # terminal 2: files there, bucket tc-local-files
npm run simulate-file-exchange                        # terminal 3, or the CLI: cli/README.md
```

The links then point at the local S3; the server answers none of them. Everything is in
memory: stop it, and the files are gone. There is no lifecycle rule locally — files are
still deleted once their last receiver has them.

Every `FileStorage` passes the same contract (`test/file-storage-contract.ts`), written
against the interface and HTTP only: the local one in `npm test`
(`file-storage-contract.test.ts`), the S3 one on a local S3 in `npm run test:s3`
(`file-storage-contract.s3.test.ts`), which starts S3Proxy itself and fails, saying
what is missing, without the jar or Java. `test/s3-file-storage.test.ts` reads the S3
links themselves, with no server — what their signature covers, and no checksum — and
runs in `npm test`.

Expired messages are never delivered and are deleted: by a sweeper every second on the
local server, by the table's TTL on DynamoDB (`design/DECISIONS.md` D8).

The DynamoDB store and the Lambda handlers are tested without AWS, against an in-memory
stand-in for the DynamoDB client (`test/fake-dynamodb.ts`), which fails where DynamoDB
would: failed conditions, cancelled transactions with their reasons, reserved words,
paging. The store passes the same tests as the in-memory one (`test/store-contract.test.ts`,
`test/invitations.test.ts`), and whole conversations run on it through the handlers, real
clients and the simulation. That is not AWS: the SAM
template has never been validated, built or deployed, and neither have the AWS adapters
— no claim that they work until they have run there. The DynamoDB table itself
is Terraform, in `infra/dynamodb`, and must exist first. Deployment is by hand:

```
source ~/.aws/tc && sam build && sam deploy --config-file samconfig.dev.toml
```
