# tap-chat (tc)

Private one-to-one messaging for people who have met in person.

- **You can only add someone face to face.** One phone shows a short-lived QR code, the other
  scans it, and Bluetooth confirms the two phones are side by side.
- **Either person can end it.** Removing a contact removes you from the other phone too.
- **The server cannot read messages, or files.** They are encrypted on the sending phone
  and only the receiving phone can open them.
- **Nothing is kept.** A message is deleted from the server when it is acknowledged, can be
  taken back by its sender until delivered, and expires after 24 hours at the latest.
  (A read receipt, which says only that a message was read, waits until it is collected.)
- **No account.** No email, no phone number, no name — only your initials.

Open source under the MIT licence. Status: **early** — a first slice runs locally (two clients exchanging encrypted messages
through the backend logic, from a terminal or from a basic Android app); nothing is
deployed. See `design/ROADMAP.md`.

## How it works

```
 mobile-app ──wss──► API Gateway WebSocket ──► ws-backend λ ──► DynamoDB tc-{stage}-{v}
     │                    (authorizer λ)            │                 ▲
     │                                              └─► push (APNs/FCM) when offline
     └──https──► S3 (encrypted files, by presigned links: D22–D25)
```

- **Identity.** On first launch the app generates a key pair. The public key is the device's
  identity; the server authenticates a device by a signature, never by an id alone.
- **Adding a contact.** See `design/DECISIONS.md` D1 and D5; what is built so far, D18.
  Only contacts can write to each other (D19).
- **One thread.** There are no per-contact conversations. Each message shows who sent it;
  tap a bubble to reply to that person, or choose who to write to in a drawer; the app never
  chooses for you. Not built yet: sent messages show for one minute; received messages
  disappear once dismissed (by replying or ticking). The server's copy is gone before that:
  it is deleted as soon as the phone has the message (`design/DECISIONS.md` D9).
- **Read.** Once you have seen a message, your phone tells the sender's phone, which marks
  it read — even days later, if the sender was away. Encrypted: the server knows only that
  it is to be kept until collected, not what it says (D26).
- **Names.** A contact appears under their initials (`PC`, or `PC2` if you already have a
  `PC`). You can give them an alias on your phone; the server never sees either.
- **Groups.** A group is three people or more who have all met each
  other, named by their initials — `AZ - BB - CD`. Each is invited, joins or declines; it exists when
  everyone has joined. It exists only on its
  members' phones: the server is told nothing, and carries each message as one more
  one-to-one message. Each person's phone checks that they know everyone in it, and tells the creator's if not; once it exists, the members check among themselves that the creator gave them all the same list (D28, D29). A message in a group is still one message to each person, saying where it was said; a group can have a nickname on one phone only.
- **What the server does know:** your initials, which devices are contacts, and when messages
  pass. Content is private; this metadata is not.

## Layout

| Folder | What |
|---|---|
| `tc-protocol/` | the wire contract: frames, envelope, auth token, validation |
| `tc-crypto/` | client-side identity and encryption |
| `ws-backend/` | the websocket backend: AWS SAM template + `lambdas/` (logic, handlers, local server) |
| `tc-client/` | one device's connection to the backend (connect, send, receive), shared by the CLI and the app |
| `cli/` | command-line client for local development |
| `infra/` | Terraform, one stack per directory: `dynamodb/`, `s3/` (media). The API Gateway is the websocket's, in `ws-backend/` (SAM) |
| `mobile-app/` | the React Native (Expo) app — Android first, iOS later (`DECISIONS.md` D12). Basic screens: contacts, add someone with a code, chat with files, settings. Also runs as a web page, for development |
| `design/` | `ROADMAP.md` (where this is going), `DECISIONS.md` (what was decided and why), `README-environments.md` |

Each folder has a `README.md`.

## Running it

Node 22 or later. From the repository root:

```
npm install
npm test             # all tests that need only Node: no AWS, no process to start, no app install
npm run test:s3      # the files on S3, against a local S3 it starts (Java; once: npm run s3:download)
npm run typecheck    # the phone app has its own: npm --prefix mobile-app run typecheck
npm run dev:server   # local websocket server; also answers file links, files in TC_FILES (./.tc-files)
npm run dev:s3       # a local S3 for the files instead (TC_S3_ENDPOINT); once: npm run s3:download
npm run file-links   # the file storage alone: a file id and its links, no contacts (ws-backend/README.md)
npm run cli -- ...   # command-line client, see cli/README.md
npm run simulate-contact-list    # twenty people meet at random, to have contact lists to look at
npm run simulate-file-exchange   # five people, one offline, send each other encrypted files
npm run simulate-receipts        # read receipts, the awkward cases on purpose, each message checked
npm run simulate-groups          # ten people propose, join and decline groups, the awkward cases on purpose; leaves a world to open
npm run app          # the phone app; needs its own install first, see mobile-app/README.md
```

## Conventions

- TypeScript, strict. Node 22+. One npm workspace for everything except `mobile-app`, which has its own install; packages are consumed as source, no build step.
- Tests are vitest, in each package's `test/` folder. `npm test` runs everything that needs
  only Node — it starts no other process and needs no other install. Tests that start a
  local S3 (Java) are named `*.s3.test.ts` and run with `npm run test:s3`. The phone
  app's install is its own: what in it can be tested without a phone lives in `tc-client`.
- Everything that can be tested without AWS is tested without AWS: handlers take their
  storage and transport as dependencies so tests run against in-memory versions.
- Infrastructure (Terraform, SAM) is deployed by hand by the maintainer; there is no CI.
- No secrets, account ids or personal data in the repository.
- Design changes are recorded in `design/DECISIONS.md`; where the project is going is in
  `design/ROADMAP.md`.

## Later

Encrypted media (uploaded straight to S3, never through the websocket); groups are begun
(D28) — one encrypted copy per member.
