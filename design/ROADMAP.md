# Roadmap

In rough order. Each line is a goal, not a specification.

## Done

- Key-pair identity, signed connection
- Encrypted one-to-one messages
- Local server, command-line client, basic Android app
- Delayed messages when not online, in memory (D15)
- 24-hour expiry: never delivered after, then deleted — memory sweeper, DynamoDB TTL (D8)
- Acknowledge and delete, as soon as received (D9)
- Take back a message that was not delivered yet (D17)
- Initials, and one-time invitation codes that exchange keys and initials — in memory,
  from the terminal (D13, D18)
- Contact list: labels numbered per list (`BB2`), aliases, listing (D13);
  `npm run simulate-contact-list` for a network of twenty to look at
- Proximity behind an interface, a room in the terminal, never sent to the backend (D18)
- Only contacts can write to each other; accepting an invitation makes two contacts (D19)
- Remove a contact, for both: both lists, waiting messages deleted (D5, D21)
- Each device encrypts only to, and shows only messages from, keys it exchanged in person
  (D20); the CLI keeps them in its profile file
- File storage behind an interface: signed, expiring upload and download links, delete;
  on the local filesystem, answered by the local server (D22)
- Sending a file to a contact: upload and download links asked over the websocket, only
  between contacts; from the terminal, and `npm run simulate-file-exchange` (D22)
- Encrypted files: a key per file, in pieces, a check value; the key sent in an ordinary
  message; `cli encrypt-file` / `decrypt-file` (D23)
- Files in the message: the file carried by the message; one upload for several
  receivers, each with a grant until it has the file, deleted after the last; offline
  receivers get it when they connect; `cli send-file`, files received in `cli chat` (D24)
- Download links few and short: 3 for a receiver and a file, 30 seconds each (D27)
- Files in the app: choose and send one, receive, show pictures, open; and the app run
  as a web page for development without a phone (`npm run app -- --web`)
- Group chat, up to its creation: the CLI proposes a group and invites people; each invitee's
  device checks that it has met everyone and, if not, tells the creator by itself; the
  invitation seen, as a third kind of receipt; each person joins or declines; all or nothing —
  created when everyone has joined, cancelled for everyone else when one cannot or will not —
  and each device keeps its invitations, and the groups it is in; removing a contact in a group:
  the one who removes leaves, unless they made it; the backend is told nothing (D28)
- Group chat, after creation: the members check once that the creator gave them all the same
  list (fingerprints, compared at creation); messages to a group, one encrypted copy each, saying
  which group they were said in — a label, so a message still waiting when the group is deleted
  arrives; a nickname for a group on one device only; leaving; the creator deleting; in the
  terminal, `chat --group`, `> to`, `group-send`, `group-send-file`, `group-nickname`, `group-leave`, `group-delete`;
  a file shared with a group: one key for all, one upload, a grant for each (D29)
- Read receipts, from the reader's device, encrypted; read on print in the terminal,
  once on screen on the phone; kept until the sender collects them, however long;
  believed only for ids the sender recorded sending to that reader, each once (D26)

## 1. Contacts

- Add in person: both confirm (D5); QR code and universal link in the app; Bluetooth
  proximity (D1)

## 2. App

Done: contacts list, add someone with a text code (a room field stands in for
Bluetooth), one thread for everything said, with who each message is from or to, and a
receiver chosen by the person in a drawer; alias, take back, remove; the contact book in
secure storage (D20).

- Messages leaving the thread: sent ones after a time, received ones once dismissed
- Screen protection and inactivity lock
- Read receipts for messages read after a reconnection or offline; a setting to turn them
  off; a cap on receipts waiting for a device that never comes back (D26)

## 3. Backend on AWS

- DynamoDB storage: messages, connections, invitations, contacts (adapters written, D16;
  nothing deployed or run on AWS yet)
- Files on S3: adapter written and tested against a local S3, bucket and permissions
  written (D25); not deployed
- One API, the websocket: `$connect`, `$disconnect`, and the `$default` wildcard every
  action falls through to, answered by ws-backend's Lambdas (D7); written, not deployed
- Deployed websocket API
- AWS AppSync Events, for cost and performance
- Phone push notifications

## 4. Hardening

- Connection proof
- Replay and duplicates
- Protocol versioning

## 5. Later

- Media: taking back a file not yet received; files larger than memory on the phone;
  a quota per device (D27); resumable uploads of large files, by multipart (D22–D25)
- Group chat, the rest (D28, D29): what a group does when the backend lacks a contact; a smaller
  group instead of all or nothing; retrying a leave or a delete that could not be told; files in a
  group in the app (the app can use `sendFileToGroup`); the app (which listens for none of this yet)
- iOS
- Recovery with the secret key
