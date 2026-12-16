# Decisions

What has been decided and why. One entry per decision; if a decision changes, rewrite the
entry rather than adding a competing one.

## D1 — Adding a contact: QR code + Bluetooth proximity

Two people add each other only when their phones are side by side.

1. **A shows a QR** in the app. It encodes a link carrying A's public key and a one-time
   secret, both in the URL fragment (after `#`) so they never reach a web server. It rotates
   every 10–15 s and the first use consumes it.
   **If Bluetooth is off or not permitted on A, no QR is shown** — A gets a message and a
   shortcut to settings instead.
2. **B scans it**, with the phone camera or the in-app scanner; the link opens the app.
   A's key has now travelled screen → camera, outside the backend.
   **If Bluetooth is off or not permitted on B, the add fails there**, before anything is
   sent to the backend, so the code is not consumed and B can retry.
   The link can be copied or forwarded; a forwarded link fails the proximity check in step 3.
3. **Bluetooth proves proximity.** While the QR is on screen, A broadcasts a random
   short-lived value over Bluetooth. **It is never sent to the backend**, nor put in the
   QR: each device mixes it with the QR secret into the invitation's key (D18), and the
   backend knows the invitation only by a hash of that key. B finds the invitation only
   if it read the QR *and* heard the value; a forwarded link, opened anywhere else, gives
   a key that matches no invitation — and does not use the real one up.
4. **B's key returns through the backend, sealed with the invitation key.** B sends its
   public key plus a MAC keyed by the invitation key. The backend only ever sees a hash
   of that key (as the token id), so it cannot swap B's key; A verifies the MAC — which
   also proves B heard the Bluetooth value.
5. **Both confirm** on their own screen, then the backend creates the contact (D5).

Notes:

- The Bluetooth value is a random value the app generates and advertises, rotating with the
  QR and single-use. Hardware addresses are not usable.
- No Bluetooth pairing, no connection, no system dialog beyond the one-time Bluetooth
  permission. A advertises, B passively scans. The user sees: show QR, scan QR, confirm.
- Require a minimum signal strength so "heard" means "close".
- Limit, accepted: this stops uninvited adds completely. Two willing people can still add
  each other remotely with effort; that cannot be made impossible.

Built so far (D18): steps 1 to 4 from a terminal, with a text code instead of the QR
and a room (`TC_ROOM`) instead of Bluetooth. Step 5 is not built: the contact is created
as soon as the invitation is accepted (D19).

## D2 — Encryption: NaCl formats, pure JavaScript

- Text messages use NaCl `crypto_box` (X25519 + XSalsa20-Poly1305), the same format as
  libsodium. It is authenticated: a message only decrypts if it was encrypted by the sender
  it claims to be from.
- Ciphertext on the wire is base64url(nonce ‖ box).
- The implementation is TweetNaCl, plain JavaScript with no native module, so the same code
  runs in Node, on Android and on iOS. A test checks its output against libsodium, so a
  libsodium-based client stays compatible.
- Files use a random key per file, the key travelling inside a normal message (D23).

Implemented in `tc-crypto`.

## D3 — Identity is a key pair

- On first launch the app generates an Ed25519 key pair. The **device id is the public
  key** (32 bytes, base64url).
- The encryption keys are derived from the same pair, so the device id is the only thing
  two people exchange.
- The backend authenticates a device by an Ed25519 signature over
  `tc-auth-v1:<deviceId>:<timestamp>`, accepted within 60 seconds. Knowing a device id
  proves nothing — every contact knows it.
- Public keys are exchanged in person (D1), never fetched from the backend.

Implemented in `tc-protocol`, `tc-crypto` and `ws-backend/lambdas/src/core/auth.ts`.

## D4 — Key storage on the phone

The secret key is stored in the iOS Keychain / Android Keystore, device-only and excluded
from backups.

## D5 — A contact needs both signatures

After D1 each device holds the other's public key. Each signs (own key, other key, QR token
id), and the backend creates the contact only when it holds both signatures for the same
unconsumed token. Either person can remove the contact, which removes it for both.

The backend therefore knows who is in contact with whom, and their initials (D13). Content stays
private; this metadata does not.

**One relationship, two records.** A contact is mutual by definition, but it is stored as
two mirrored records — "A's contact B" and "B's contact A" — each holding that side's label
(D13). The two are always written and deleted together in one all-or-nothing operation, so
they cannot disagree.

**Breaking a contact** — either person can, at any time:

- both records are deleted;
- messages still waiting between the two, in either direction, are deleted;
- the other person is not told: the contact simply disappears from their list;
- nothing about the former contact is kept.

**Adding someone who is already a contact** changes nothing: no second contact, no new
label.

Built so far (D19, D21): the mirrored records — in memory, or on DynamoDB (D16) — created
in the same step as the invitation is accepted, and breaking a contact as above — both records and the waiting
messages deleted, and both devices' lists updated without a word to the other person. Not
yet the two signatures: A consents by showing the code, B by accepting it, each over its
own authenticated connection. Whether the signatures are still wanted on top of that is
open.

## D6 — No account recovery, for now

A new phone is a new identity; contacts are added again in person.

**Deferred, not rejected:** letting a person type their secret key into the app on a new
phone, which restores the same identity and therefore their contacts. To be decided later.
Known costs: whoever holds the key is that person for good; the old phone keeps working;
labels and aliases do not come back (D13).

## D7 — One API: the websocket, every request answered by ws-backend's Lambdas

Everything a device asks of the backend goes over the websocket (API Gateway, `ws-backend/
template.yaml`), and is answered by ws-backend's Lambdas — no other API, and nothing
reading or writing the table but them.

- **Three routes.** `$connect`, behind the device authorizer (D3); `$disconnect`; and
  `$default`, the wildcard. No route is declared per action: every frame after
  connecting — `send`, `ack`, `fetch`, `unsend`, `invite`, and any action to come —
  falls through to `$default`, and the Router Lambda reads the action itself
  (`src/core/router.ts`), the same code the local server runs. A new action is code in
  the Router, never a new route, a new integration or a new template.
- **Messages missed while offline** come with `fetch` (D15), over the same connection —
  delivered, and so no longer taken back (D17), and acknowledged (D9), as any other.
- **Not chosen: a REST API reading DynamoDB by itself**, API Gateway turning requests
  into DynamoDB calls with VTL mapping templates and no Lambda. Tried, and removed: a
  template makes one DynamoDB call, so it could serve a single read — which could not
  even mark what it gave as delivered — while every other request needs the Lambdas
  anyway (contact checks, posting to other connections, several writes at once). Two
  ways in, two things to secure and test, for one read the websocket already gives.

`test/api-routes.test.ts` holds the template to this: one websocket API, those three
routes, `$default` to the Router, every integration a Lambda proxy, and every action of
the protocol handled in the Router's code.

## D8 — After 24 hours a message is never delivered, and it is deleted

A message nobody acknowledged lives 24 hours (`MESSAGE_TTL_SECONDS`). Two mechanisms,
because they guarantee different things:

(One exception: a read receipt, sent `lasting`, has no expiry and waits until it is
collected — D26. Everything below is about every other message.)

- **Never delivered after expiry — exact, on read.** Every read skips anything with
  `expiresAt <= now`, whatever the storage has or has not cleaned up yet.
- **Deleted after expiry — in the background.** On DynamoDB, every message carries
  `ttl = expiresAt` and the table's TTL deletes it; AWS does this "typically within a few
  days", not to the second, which is why the read check above is needed. In memory, a
  sweeper (`setInterval`, every second on the local server) deletes expired messages
  whoever they are for, and a read sweeps first.

The lifetime is a setting of the backend (`Deps.messageTtlSeconds`): 24 hours when
deployed, as short as one second in tests and local runs (`MESSAGE_TTL_SECONDS=1 npm run
dev:server`) to watch it happen — never longer than 24 hours. Times are whole seconds, so
a lifetime of N seconds ends between N−1 and N seconds after sending.

If deletion within days is ever not enough on DynamoDB, the next step is a scheduled
sweep; it needs an index by expiry time, which the unused GSI1 can carry (D16). Not built.

Same principle for media on S3.

## D9 — Messages are deleted on acknowledgement, as soon as they are received

A message stays on the backend until the receiver acknowledges it, or 24 hours.

- **The client acknowledges a message as soon as it has handed it to the app** — not when
  a person dismisses it. From then on the message exists only in that app's memory:
  close, clear or restart the app and it is gone, from everywhere. Like something said
  aloud, it cannot be heard twice.
- Only the receiver can delete a message: the backend takes the device from the
  authenticated connection, never from the frame, and an acknowledgement naming someone
  else's message does nothing.
- The backend answers an acknowledgement with nothing — not even whether the message
  existed — and the sender is not told (D14). Repeating one is harmless. Acknowledged is
  not read: that the person has seen it is for their device to say, later (D26).
- Delivery is at least once: a message the client never acknowledged (connection lost
  first, nobody listening yet, or undecryptable) is delivered again on the next `fetch`,
  until it expires. One that could not be decrypted is never acknowledged; it expires.
- A client that is sent a message it has already shown does not show it again, and
  acknowledges it again: the first acknowledgement was lost.

## D10 — Push notifications carry no content

The backend cannot decrypt, so a push says only that there is a new message.

## D11 — Screen protection

Android blocks screenshots (`FLAG_SECURE`). iOS cannot block them: the app covers its
content in the app switcher and when in the background, and detects screen capture.
The app locks after 2 minutes of inactivity.

## D12 — Android first, iOS kept possible

The app is built and tested on Android. iOS is not built or tested for now, but nothing may
rule it out, so that supporting it later is a small step:

- React Native with Expo; the `ios/` and `android/` folders are generated, never edited by
  hand.
- No native module for encryption (D2).
- Only libraries that support both platforms.
- Platform-specific behaviour (Bluetooth permissions, screenshot blocking, key storage)
  sits behind one small module each, with the iOS side left as a clearly marked gap.
- No claim that iOS works until it has been run on a device.

## D13 — Names: initials, a label per contact, an alias

Three layers, from least to most personal:

1. **Initials.** A new user gives only their initials (1 to 4 letters). This is the only
   name the backend ever holds. Initials are not unique.
   They are the letters A to Z, stored upper case (the app upper-cases what is typed).
   Letters only, so a label such as `PC2` always reads as initials and a number; A–Z
   only, so two labels that look alike are alike (a Cyrillic `А` is not an `A`).
   The device keeps them; the backend is given them only inside an invitation, and keeps
   them only as long as it (D18).
2. **Label.** When A adds B, A's device gives B a label in A's list: B's initials, or the
   initials followed by a number if A's list already has that name (`PC`, then `PC2`,
   `PC3`…), taking the lowest number that is free. The label is fixed when the contact is
   added: it does not change if another contact is removed, if B is met again, or if B
   later changes their initials. Each side has its own label for the other: if A already
   knows a `BB`, B is `BB2` in A's list — and only there.
3. **Alias.** A can give a contact any name on their own device ("Sam", "Tennis
   partner"), and change or remove it at any time. It is shown instead of the label.
   It is stored only on that device and never sent, so it is lost if the device is.

- **Every name in one list is different.** Labels and aliases together: an alias that is
  already another contact's label or alias is refused, and a new contact's label skips
  any name in use, aliases included. Compared ignoring case, so `sam` and `Sam` are the
  same name. An alias is 1 to 32 characters of any kind, without control characters.
- **An alias does not free its label.** The label stays the contact's, visible beside
  the alias (`Sam (BB2)`), and the next `BB` is still `BB3`.
- **A contact is found by any of its names** — alias, label, or device id — which is how
  the CLI's `chat --to` and `alias` take one.
- **Kept on the device, not on the backend.** The label is computed and stored in the
  device's contact book (D20), like the alias. This replaces the earlier plan of storing
  labels on the backend: since devices keep their own contact books, the backend has no
  use for them, and holds one thing fewer. The cost: a restored account (D6) would not
  get its labels back, only its contacts — and only from the backend's side.

## D14 — No presence, and the backend never says what happened to a message

A person never learns whether someone else is connected, or has received a message. That
a message was read, they learn only from the reader's own device (D26) — never from the
backend.

- When a message is sent, the backend answers only "accepted". The answer is identical,
  and is given before any delivery attempt, whether or not the receiver is online.
- Acknowledging a message deletes it; the sender is not notified.
- Taking back a message (D17) gets no answer, so it cannot tell the sender whether the
  message had been delivered.
- Nothing shows who is online, when someone was last seen, or that someone is typing.
- **Read receipts** are the one exception, decided in D26: once a person has seen a
  message, their device tells the sender's device, end to end encrypted, in a message
  the backend keeps until the sender collects it. The backend cannot read it, and says
  nothing.

This is about what other people can learn. The backend itself necessarily knows which
devices are connected, in order to deliver messages; it does not pass that on.

"For now": this can be revisited, but anything that reveals another person's activity
needs its own decision here first, as read receipts have (D26).

## D15 — Waiting messages are fetched over the websocket, right after connecting

A message for a device that is offline stays stored (D8, D9). When the device connects it
sends a `fetch` frame, and the backend answers on that connection with one `message` event
per unexpired message addressed to it, oldest first.

- **Why a frame and not a push on connect:** API Gateway does not let the backend post to
  a connection while `$connect` is running, so anything sent from `$connect` would be lost.
  A frame goes through `$default` and behaves the same locally and on AWS.
- A message sent while the receiver is connecting can reach it twice (live, and in the
  answer to `fetch`). Message ids are unique; the client shows each id once.
- A delivered message is deleted when the device acknowledges it (D9). One it has not
  acknowledged comes again on the next `fetch`.
- Nothing about this is visible to the sender (D14).
- There is no other way to get them: one API, the websocket (D7).

## D16 — One DynamoDB table, keyed by who needs to find what

Everything lives in the single table from `infra/dynamodb` (PK, SK, one generic GSI, TTL
on `ttl`). The layout follows the access patterns, not the other way round:

| Item | PK | SK |
|---|---|---|
| connection, by id | `CONNECTION#<connectionId>` | `CONNECTION` |
| connection, by device | `DEVICE#<deviceId>` | `CONNECTION#<connectionId>` |
| message | `DEVICE#<to>` | `MSG#<id>` |
| contact, one per side | `DEVICE#<owner>` | `CONTACT#<other>` |
| invitation | `INVITATION#<tokenId>` | `INVITATION` |
| file being sent (D22) | `FILE#<fileId>` | `FILE` |
| a receiver's grant for it (D24) | `DEVICE#<to>` | `FILE#<fileId>` |

A message item also holds the envelope's fields, `ttl`, and `delivered: true` once it has
been handed to its receiver (D17). A lasting one — a read receipt (D26) — has neither
`expiresAt` nor `ttl`: the table never deletes it, and reads take it whatever its age
(`attribute_not_exists(expiresAt) OR expiresAt > :now`).

- **Every read is on the base table, strongly consistent. No index is used.** A GSI can
  only be read with eventual consistency, and two reads cannot live with that (below).
- **A connection is stored twice, written and removed in one transaction.** By connection
  id, because that is all a `$disconnect` event carries and the first frame can arrive
  right after `$connect`. By device, to deliver live.
- **Why "by device" must be consistent.** A message is stored, then the receiver's
  connections are read. A device writes its connection, then fetches. With consistent
  reads one of the two always happens: the sender sees the connection and the message is
  pushed, or the connection came later and its fetch sees the message. With an index, a
  message sent a moment after the receiver's fetch could be missed by both, and wait
  until the receiver's next connection.
- **Messages sit in the receiver's partition.** A `fetch` sent right after connecting sees
  a message written a moment earlier. Acknowledgement (D9) and contact-break deletions
  (D5) start from a receiver the backend already knows too.
- **The sort key is the message id, not the time.** An acknowledgement carries only the
  id, and the receiver comes from the connection: together they are the exact key, so
  acknowledging is one delete with no read first. Oldest-first order is restored by
  sorting on `sentAt` after reading, which costs nothing because `fetch` reads the
  receiver's messages anyway.
- **GSI1 stays declared and unused.** An index is used when an access pattern cannot be
  answered from a partition the backend already knows — not before.
- The `ttl` attribute is `expiresAt` on messages (best effort; reads still filter, D8)
  and connect time + 3 hours on connections, which only matters if a `$disconnect` was
  lost: API Gateway closes every websocket within 2 hours anyway.
- Key prefixes (`CONNECTION#`, `MSG#`, `CONTACT#`) keep item types apart inside a
  `DEVICE#<id>` partition.
- **A contact is two items, one in each side's partition** (D5): "is X my contact" — on
  every `send` — is one consistent read of an exact key, and "all my contacts" — a sync,
  D21 — one query of a partition the backend already knows. Still no index. The item
  holds who and whom, nothing else: no names (D13), no `ttl` — a contact lasts until
  removed. Both items are written together and deleted together, in one transaction.
- **An invitation is found by its token id**, all an acceptance carries. It holds the
  inviter, their initials, its expiry — also its `ttl`, so the table deletes it (D8) —
  and `acceptedBy` once accepted. Never the invitee's initials: those are only relayed.
- **Accepting is one transaction** — an update of the invitation, conditional on it
  existing, being the inviter's, unexpired and not yet accepted, and the two contact
  items. All or nothing: two devices racing for one invitation cannot both get it, and a
  contact is never half made. A consistent read comes first, for the initials to answer
  with, and refuses most bad attempts without a transaction. A transaction cancelled by
  its condition is a refusal like any other; cancelled for another reason (a conflict
  with another transaction on that item at that instant), it is an error — nothing was
  written, so the invitation is still there to accept.
- **Removing a contact** is one transaction deleting both items; then the messages
  between the two are deleted from each receiver's partition, one query and one delete
  per message (D21).

Implemented in `ws-backend/lambdas/src/adapters/dynamodb-store.ts`; the Lambdas use it for
everything (`adapters/aws.ts`). Tested without AWS: every `Store` and `ContactStore`
behaviour runs against both the in-memory store and this one talking to an in-memory
stand-in for the DynamoDB client (`test/store-contract.test.ts`, `test/invitations.test.ts`,
`test/fake-dynamodb.ts`), and so do whole conversations through the router, the Lambda
handlers, real clients (`tc-client/test/e2e-dynamodb.test.ts`) and the twenty-person
simulation. The stand-in fails where DynamoDB fails — conditions, cancelled transactions
with their reasons, reserved words, paging — and is tested for it. It is not DynamoDB:
nothing has run on AWS yet. `TC_STORE=dynamodb npm run dev:server` runs the local server
on this store and the stand-in, to try it by hand.

## D17 — A sender can take back a message until it is delivered

A sender may delete what they sent and the receiver has not received yet: one message
(`unsend` with its id — what an app would offer on a message) or everything they sent to
one person (`unsend` without an id — the CLI's `> delete`). Only their own messages: the
sender is taken from the authenticated connection, never from the frame.

- **Delivered means handed over, not acknowledged.** The receiver can have a message on
  screen before it acknowledges it, so the backend marks a message delivered the moment
  it starts handing it to one of the receiver's connections — live, or in answer to
  `fetch` — and a delivered message can no longer be taken back. It is marked *before*
  it is posted: if the connection turns out to be gone, that message cannot be taken back
  either, which is the safe side to err on.
- **Whichever comes first wins.** Marking succeeds only if the message still exists, and
  taking back succeeds only if it is not marked; on DynamoDB both are conditional writes.
  So a message taken back is never delivered afterwards, even by a `fetch` already under
  way, and a delivered one is never deleted by its sender.
- **No answer, ever (D14).** Saying what was deleted would say what was delivered. The
  backend answers `unsend` with nothing, so the CLI can only say "whatever they had not
  received yet is gone", never how many.
- The mark is backend bookkeeping: it is not part of the envelope, and it is deleted with
  the message.
- On DynamoDB this stays in the receiver's partition (the frame names the receiver): one
  conditional delete for one message; for all, a consistent query of that partition for
  the sender's undelivered messages, then one conditional delete each. No new index.
- **Messages only, never a read receipt** (D26). A receipt is a message its sender
  sent, so "everything I sent to B" would include it: B reads A's message while A is
  away, types `> delete`, and A never learns it was read. So the backend never takes
  back a lasting message, undelivered or not — with the rest, or named by its id, which
  its sender was told. In memory, unsend skips it; on DynamoDB the query leaves it out,
  and the delete's own condition (`attribute_exists(expiresAt)`) refuses it, so naming
  it does nothing either. The answer is the same nothing, so the sender cannot even tell
  it stayed.

## D18 — Invitation codes: meeting, and becoming contacts

Adding someone in person (D1) as built so far: two devices side by side exchange their
keys and initials with a short-lived, one-time code, and become contacts (D19). It works
from a terminal today, where a room stands in for Bluetooth; the phone will show the
code as a QR code and use Bluetooth.

1. **A invites.** A's device makes a random 32-byte secret and starts announcing a
   proximity value (below). The invitation key is HMAC-SHA-512-256 (libsodium's
   `crypto_auth`) keyed by the secret, over `tc-invite-key-v1:<proximity value>`. A sends
   the backend only the key's token id — the first 32 bytes of SHA-512 over
   `tc-invite-token-v1:` and the key — with A's initials. The backend keeps the invitation
   for `invitationTtlSeconds` and answers how many seconds that is. A shows the code: A's
   device id and the secret. The proximity value is not in it.
2. **B accepts.** B reads the code, senses the proximity value, derives the same key, and
   sends the token id, A's device id as read from the code, B's initials, and a MAC:
   HMAC-SHA-512-256 keyed by the invitation key, over `tc-invite-v1:<A>:<B>:<B's
   initials>`. B's device id is taken from the connection.
3. **The backend lets it be accepted once.** Only if it exists, has not expired, names A
   as the inviter and has not been accepted yet — checked and recorded as one step, in
   which A and B also become contacts (D19). It then answers B with A's initials, and
   relays B's device id, initials and MAC to every connection A has open.
4. **A checks the MAC** with the key, and believes B only if it matches. The backend
   never saw the key, so it cannot swap B's key or initials.

**Proximity** sits behind one interface, `Proximity` in `tc-client`: the inviter
*announces* a value, the invitee *senses* it. The value is mixed into the key on each side
and never sent anywhere — not to the backend, not in the code.

- **Terminal: a room.** Both people set the same `TC_ROOM`; its value is the proximity
  value (`cli/src/room.ts`). Without `TC_ROOM`, inviting and accepting both fail at once,
  with a message saying so. A stand-in only: anyone who knows the room name counts as
  nearby, and room names are easy to guess — someone holding a code could try a few
  within its 20 seconds. Good enough to develop with; nothing limits how often they try.
- **Phone, for now: a room too.** The app has a room field, `1` by default, so two phones
  — or a phone and a terminal with `TC_ROOM=1` — can add each other without touching it
  (`mobile-app/src/room.ts`). The same stand-in, with the same weakness. The code is
  shown and entered as text; the QR code is not built.
- **Phone, later (not built): Bluetooth.** The inviter advertises a random value, rotating with
  its QR code; the invitee scans for it, ignoring weak signals (D1). Random values
  cannot be guessed, which closes the gap rooms leave.
- **Unavailable means nothing is sent.** If the inviter cannot announce, no invitation is
  registered or shown. If the invitee cannot sense, the acceptance fails before reaching
  the backend, so the invitation is not used up and the invitee can try again (D1).
- **Wrong place means not found.** A code accepted from another room derives another
  token id: the backend finds nothing, answers `invitation_invalid`, and the real
  invitation stays open for the person who is actually there.

Details:

- **Lifetime.** 20 seconds by default (`INVITATION_TTL_SECONDS`); a setting of the backend,
  from 1 to 300 seconds, because the backend is what refuses an expired code. Like
  messages (D8): refused on read from `expiresAt`, and deleted by the sweeper in memory.
  The phone will rotate its QR more often than that (D1: every 10–15 s), so a code scanned
  just before it changes still works.
- **One answer for every refusal.** Unknown (which includes the wrong room), expired,
  already accepted, or naming another inviter: all `invitation_invalid`. Refusals that
  come before the invitation is looked at — B accepting its own invitation, or naming the
  wrong inviter — do not use it up.
- **Nothing about A's presence (D14).** B's answer is the same whether or not A is still
  connected to hear it.
- **What the backend holds:** token id, A's device id and initials, expiry, and once
  accepted, B's device id; and from then on, the contact (D19). Not the secret, not the
  key, not the proximity value. Not B's initials — those are only relayed. The invitation
  goes when it expires.
- **A's initials reach B from the backend**, not from the code, and are not covered by
  the MAC: the backend holds initials anyway (D13). A's key comes from the code only.
- **If the MAC does not match** — only possible if the backend is not honest, or a bug —
  A's device does not add that key to its contact book (D20) and tells A; the invitation
  stays open until it expires. The backend has made the contact on its side regardless,
  which gives it nothing: A's device will neither encrypt to that key nor show what comes
  from it, and ends that contact on the backend at its next sync (D21). Refusing it on
  the backend in the first place is the confirmation step (D5), not built.
- **What is swappable.** On the backend, invitations and contacts sit behind their own
  port, `ContactStore` (`ws-backend/lambdas/src/core/ports.ts`): in memory, or on
  DynamoDB (D16). On the device, two seams in `tc-client`: how the code travels,
  `InvitationCodec` — a line of text between terminals now (`tc1.<device id>.<secret>`);
  on the phone a universal link carrying the same text in its fragment (after `#`, never
  sent to a web server), shown as a QR code — and how proximity is proven, `Proximity`.
  Registering, accepting and checking are the same code for both (`TcClient`).

## D19 — Only contacts can write to each other

The backend refuses a message from a device to anyone who is not its contact. A contact
exists only once an invitation between the two has been accepted, in person (D18).

- **Checked on `send`, before anything is stored.** The answer is `not_a_contact`; the
  message is not stored, and the receiver learns nothing.
- **The refusal tells the sender nothing new.** Contacts are mutual and each side has its
  own list (D5), so the sender already knows. It depends only on the contact, never on
  whether the receiver is connected (D14).
- **Both sides or neither.** A contact is two mirrored records, written in the same step
  as the invitation is accepted; if the two already were contacts, nothing changes.
- **Other frames are unchanged.** `fetch` and `ack` concern only the device's own
  messages; `unsend` only its own undelivered ones.
- **Where it is kept.** With invitations, behind `ContactStore`: in memory locally, in the
  DynamoDB table on AWS (D16). The check on `send` is a consistent read, so a message
  sent a moment after an acceptance is allowed.
- **Not what protects the messages.** This list lets the backend refuse strangers; it is
  the backend's, so an honest backend is needed for it to mean anything. What keeps a
  dishonest one out of the conversation is each device's own list (D20).
- **Removing a contact** (D5, D21) deletes both records and everything waiting between
  the two; from then on each is refused like any stranger.

## D20 — Each device trusts only the keys it exchanged in person

Each device keeps its own contact book: the keys it met in person, with their initials.
It encrypts only to those keys and shows messages only from them. Whatever the backend
says, or someone types, no other key is ever used.

**Why.** The invitation exchange (D18) is built so that the backend cannot slip its own
key in: the inviter's key travels screen to camera, and the invitee's comes back sealed
with a MAC the backend cannot make. That only helps if the checked keys are the ones
used afterwards. A device that would encrypt to any device id it is given — typed by a
person, or handed over by the backend — could be talked into encrypting to the backend,
which would then read every message and pass it on.

- **How a key gets in — only two ways.** The inviter's key, read from its code, when the
  invitee accepts; and the invitee's key, when the inviter's device has checked its MAC.
  Never from the backend alone, and never from a device id typed in.
- **Sending** to a key that is not in the book is refused on the device (`NotAContact`),
  before anything is encrypted. The backend's own refusal (D19) comes second.
- **Receiving:** a message from a key not in the book is not shown and not acknowledged.
  Properly encrypted and signed or not, it is not from anyone this device met. (If it is
  from a contact being added at that very moment, it comes again on the next fetch.)
- **A MAC that does not match** is reported to the person — only a dishonest backend, or
  a bug, can cause one — and the key is not added.
- **Names** come with the key: the initials — the invitee's covered by its MAC, the
  inviter's from the backend (D18), a display name either way — and from them the label,
  given when the contact is added; the alias, later, by the owner (D13).
- **Where the book is kept** sits behind one interface, `ContactBook` (`tc-client`): the
  profile file in the terminal (`.tc/<name>.json`, with the keys — development only), the
  platform's secure storage on the phone (`mobile-app/src/contact-book.ts`), in memory
  in tests. Like
  aliases (D13), it never leaves the device.
- **Removing a contact** takes it out of both devices' books (D21). The backend can make
  a device drop a contact, never add one.
- **Trying it with many people:** `npm run simulate-contact-list` has twenty profiles meet at random
  through the real exchange, so lists have numbered labels and aliases (`cli/README.md`).

## D21 — Removing a contact reaches both lists

Either person can end a contact, for both (D5). Since each device keeps its own list
(D20), ending it on the backend is not enough: the other device has to drop it too.

1. **The one removing asks the backend** (`remove`), and waits for its answer. The backend
   deletes both contact records, then every message still waiting between the two, in
   either direction, delivered or not. The answer, `removed`, is the same whether or not
   they were contacts. Then that device drops the contact from its list.
2. **Devices connected now are told at once:** `contact_removed` goes to every connection
   of both people — the other person's devices, and the remover's other devices.
3. **Devices that were offline catch up when they connect:** a device asks the backend
   for its contacts (`contacts`) and drops any the backend no longer has. The CLI does it
   after every connection, `cli contacts` included; the app will when opened.
4. **The same sync ends half a contact.** A contact the backend has and the device does
   not — the inviter's connection dropped before it was told of the acceptance, or its
   MAC did not match (D18) — is one the device never checked. It asks the backend to
   remove it, which also deletes what was waiting and drops it from the other device's
   list. So the two lists and the backend end up agreeing: both, or neither. Not while
   an invitation of this device is open or being accepted, when the backend may simply
   know first. The confirmation step of D5 would prevent the half contact instead of
   repairing it; it is still not built.

- **Nothing is kept for the other side.** No notice waits on the backend for an offline
  device: it learns from the backend's list, which simply no longer has the contact
  (D5: nothing about the former contact is kept).
- **The other person is not told.** Their device drops the contact quietly — no message,
  no notification; the CLI's chat prints nothing. It is noticed only by its absence, or
  when writing is refused.
- **Only removals follow the backend; additions never do.** A `contact_removed`, or a
  list, can make a device drop a contact; nothing the backend says can make it add one
  (D20). So a dishonest backend can end contacts — it could refuse to deliver anyway —
  but still cannot put its own key into a list.
- **One answer cannot empty a list.** If the backend's list has none of the device's
  contacts, and the device has more than one, the device drops nothing and says so
  (`syncContacts()` resolves `refused`; the CLI prints a warning). The keys in a list can
  only be had again by meeting, so a backend that has lost its data — a restart, a new or
  wrong table, a bug — must not be able to delete them all at once. The cost: someone
  whose every contact removed them while they were offline keeps those names until they
  try to write, and is refused. A single contact, or some among several, is still
  dropped as above.
- **Groups they share (D28): the one who removes leaves — unless they made the group, and then the
  other is taken out.** The group is made of people who have all met each other; when two of them
  stop being contacts it cannot stay as it is. The one who removed goes, as their own act; the
  creator alone stays, because it is the creator's group. A contact that ends *for them* — it
  was the other who removed this device, or a device that was away learns it at its next sync —
  works the same way read from the other side: if they made the group, this device is taken out;
  otherwise they left, and are gone from its list. Quiet, like the contact (D21): nothing printed
  to the one taken out. The others in the group are told (D28).
- **Removing someone who is not a contact does nothing.** The answer is the same
  `removed`, but nothing is deleted and nobody is told: a device cannot make the backend
  write to one it never met.
- **A contact being added while a list is on its way is kept.** The backend's list may
  have been read just before an invitation was accepted; the device does not drop a
  contact it added after asking.
- **Meeting again starts afresh.** A new invitation, a label computed anew (often the
  same one), no alias: nothing of the old contact was kept (D13).
- **Edge left open:** a message being sent at the very moment of removal — checked as
  between contacts just before, stored just after the waiting messages were deleted — is
  stored. Its receiver's device does not show it (D20) and does not acknowledge it, so it
  expires after 24 hours.
- **The dev server keeps contacts in memory** (even with `TC_STORE=dynamodb`, whose
  stand-in table is in memory too). Restart it, and the backend no longer has them: a
  device with one contact drops it the next time it connects, one with several keeps its
  list (above) but is refused when it writes, until the two meet again. On AWS the table
  keeps them.

## D22 — Files go by signed, expiring links, never through the backend

A file (media, later) is encrypted on the sending device, so only the two people can
read it (D23: a random key per file, travelling inside a normal message). The
backend stores opaque ciphertext, and never carries it: websocket frames and Lambda
payloads are small, and S3 can take the bytes directly. Instead the backend hands out
links, and the device uses them over plain HTTP:

- **an upload link** — PUT the file's bytes, at most a given size;
- **a download link** — GET them.

Both are signed and expire, like S3 presigned URLs: anyone holding a link can use it until
then, and nobody can change what it allows. A download link gives only ciphertext.

**Asking for the links: two frames, like `invite` and `accept`.** Only between contacts.

1. **The sender asks** `upload_link` with its receivers — one, or up to 50 for one
   upload (D24) — and the file's size. The backend refuses the whole request if any is
   not a contact (`not_a_contact`, D19); otherwise it chooses a file id, records the
   file — sender (from the connection), receivers, size, expiry — and answers with the
   id and a link taking at most that many bytes.
2. **The id reaches each receiver** inside an ordinary encrypted message, with the
   file's key (D23, D24). The backend never sees it there.
3. **A receiver asks** `download_link` with the id. Only a device the file was sent to
   can have a link, only while the sender is still its contact, only until it has said
   it has the file (D24), and only until the file expires; anything else is
   `file_invalid`, without saying which. The answer says who sent it and its size.

- **A file lasts as long as a message may wait** — 24 hours (`MESSAGE_TTL_SECONDS`, D8)
  from its upload link — so a receiver who is offline still gets it; sooner, once every
  receiver has it (D24).
- **A download link lasts 30 seconds, and a receiver is given 3 for one file** (D27).
- **A link lasts 2 minutes** (`FILE_LINK_TTL_SECONDS`), never past its file: a link is
  a bearer secret that cannot be taken back once handed out. A setting of the backend,
  from 1 second to 5 minutes (`FILE_LINK_TTL_SECONDS=300 npm run dev:server`).
- **Each device checks its own book too** (D20): it asks for no upload link to a key it
  did not meet in person, and takes no file from one, whatever the backend says.
- **The backend tells nobody** (D14): the receiver learns of a file only by being given
  its id; the backend never tells the sender whether it was downloaded. The receiver's
  own device does, in a file receipt (D26).
- **Removing a contact ends its files:** each one's grants for the other's files end
  (D24), and a file nobody else is waiting for is deleted at once.
- **Where it is kept:** the file by its id, and a grant per receiver in that receiver's
  partition (D16, D24), so a lookup can only find the asker's own; the bytes in
  `FileStorage`.

- **One port, `FileStorage`** (`ws-backend/lambdas/src/core/ports.ts`), beside `Store` and
  `ContactStore`: make an upload link, make a download link, delete a file. Files are not
  in the table. Every implementation passes the same tests, which use only the interface
  and HTTP (`test/file-storage-contract.test.ts`).
- **File ids** are 32 random bytes, base64url, chosen by the backend (`newFileId()`).
  Anything else is refused before it becomes a path or a key.
- **Lifetimes** of links: 1 second to 24 hours — nothing about a message outlives it
  (D8). Sizes: 1 byte to 5 GiB, S3's limit for a single PUT.
- **Refusals:** 403 for a link that is not signed right or has expired, whether or not
  the file exists; 404 for a file that is not there (on S3, only if the signer may list
  the bucket — otherwise S3 answers 403); any other size, or none declared, refused and
  nothing stored.
- **Deleting** a file makes every download link answer 404. An upload link still within
  its lifetime can store it again, as on S3.

**Local: `TC_FILES`** (default `./.tc-files`, git-ignored). Files are kept one per id,
written aside and renamed when complete, so a refused or interrupted upload leaves
nothing. Links are signed with HMAC-SHA256 — over method, path, expiry and size —
with a key made on first use in `TC_FILES/.signing-key`. The dev server answers them on
its own port under `/files/`, over HTTP: one Node server takes both websocket upgrades
and plain requests. `npm run file-links` makes links with the same key, as a Lambda
presigns S3 links without asking S3.

**AWS: S3 presigned URLs** (D25). No server of ours is in the path of the bytes, so none
needs to be added for HTTP: devices talk to S3. Only making the links is ours — a
websocket frame, in the Router Lambda.

**An upload is exactly its size**, not at most: a presigned PUT can only sign an exact
`Content-Length`. The device knows the size, since it encrypts first (D23). Chosen over a
presigned POST with a `content-length-range` policy — a true maximum, but a form upload
instead of a PUT, and a link that is a URL plus fields — and over checking after the
fact, which leaves S3 holding an oversized file until then. The local storage holds
uploads to the same rule.

**Deleted once everyone has it (D24), or after expiry.** Expiry works like messages'
(D8), two mechanisms: nothing is handed out past expiry, exactly — the grant is checked
on read, and the links end with the file — and the bytes are deleted in the background.
Locally, the server's sweeper deletes a file once its upload is a lifetime old: never
before it expires, at most a lifetime after. On S3, a lifecycle rule does the same by age,
in whole days (`infra/s3`). The records go with DynamoDB's TTL, or the memory sweeper.

**Not built:** taking back a file not yet received, as a message can be (D17).

## D23 — A file is encrypted with a key of its own, in pieces, with a check value

Not with the device keys, as messages are (D2). Sending a message to many is cheap: one
small encryption for each. A file is large, and in a group it would be encrypted again
for every member. So a file is encrypted once, with a new random key, and that key goes
to each receiver in an ordinary encrypted message.

1. The sender makes a random key and encrypts the file with it.
2. It asks for an upload link (D22), for the encrypted size.
3. It uploads the encrypted file.
4. It sends the receiver an ordinary encrypted message carrying the file id, the key,
   the check value, and what else it wants to say: size, name.
5. The receiver gets the message and decrypts it, as any other.
6. It asks for a download link, downloads, verifies and decrypts.

**The format** (`tc-crypto/src/file.ts`): a header — `TCF1` and a random 16-byte nonce
prefix — then the file in pieces of 64 KiB, each sealed with NaCl's `secretbox`
(XSalsa20-Poly1305, libsodium's `crypto_secretbox_easy`), the last piece holding what is
left (0 to 64 KiB). A piece's nonce is the prefix, the piece's number and a flag saying
whether it is the last: the STREAM construction (Hoang, Reyhanitabar, Rogaway, Vizár,
2015). So each piece is checked as it arrives, and a piece altered, moved, repeated,
dropped or cut short does not open — nor does a file cut at a piece's end, whose new
last piece was sealed as not the last. The key is 32 random bytes, for one file only.

**The check value** is for what the pieces cannot catch. Anyone with the key can seal
pieces that open with it: the receiver, and in a group every member. The pieces alone
do not say which file the sender encrypted. The check value does: a SHA-512 chain over
the encrypted file — H₀ over the header, then one link per sealed piece, keeping the
first 32 bytes. It travels in the sender's own message, which only the sender could have
written, so a file swapped by anyone holding the key is refused. A chain rather than one
hash, because TweetNaCl's SHA-512 takes its input whole; one link per piece keeps memory
flat. Two encrypted files with the same check would need a SHA-512 collision.

- **Never whole in memory.** Encrypting and decrypting read and write a piece at a time
  — measured: a 170 MiB file through both with the heap capped at 48 MiB, 14 MiB used.
- **Nothing unverified is kept.** Each piece is passed on once it opens, but the check
  is only known at the end, before the last piece is passed on. Until decryption
  finishes, what was passed on is not the file: the CLI writes it aside and keeps it
  only if everything verified, never over an existing file.
- **Refusals say roughly what happened**, never more than can be known: a piece that does
  not open (altered, moved, cut, or another key — these cannot be told apart), a check
  that does not match, or not an encrypted file at all.
- **Plain NaCl, so libsodium can read it.** `test/libsodium-compat.test.ts` opens a file
  with libsodium alone, and decrypts one libsodium made.
- **Speed.** TweetNaCl is pure JavaScript (D2): about 11 MiB/s each way on the
  development sandbox, a machine about ten times slower than a laptop. Phones without a
  JIT will be slower for large files. The format is libsodium's primitives, so a native
  libsodium could take over on the phone without changing a single file.

**What the server learns:** the encrypted size, which is the file's size plus 16 bytes
per 64 KiB and 20 — so roughly how big the file is. Names, types and keys only ever
travel inside messages. Padding files to hide their size is not done.

**From the terminal:** `cli send-file` does the six steps, and `cli chat` receives files
by itself (D24). By hand, `cli encrypt-file <file>` prints the key and the check value,
and `cli decrypt-file --key <key> --check <check> <file>` refuses anything that does not
verify. `npm run simulate-file-exchange` runs the six steps between five people, and
shows a file altered on the way, another file made with the same key, and a wrong key
all refused.

Step 4 is part of the message format: the message's payload carries the file (D24).

## D24 — A shared file goes for each receiver when it has it, and for all after the last

A message is copied per receiver: each receiver's copy is deleted when that receiver
acknowledges it (D9). A file is stored once, however many receive it (D23): it cannot
be deleted when the first receiver has it, while others — in a group, or offline — still
have not. Yet someone who has it should not be able to download it again.

**A grant per receiver.** When a file is sent, the backend records the file and, for
each receiver, a grant: that receiver's right to download it — what a message's own
copy is to a message. The bytes stay where they are; each receiver's access is its own.

1. A receiver that has the file — downloaded, verified, decrypted, kept — says so:
   `file_ack`, the counterpart of a message's `ack`. Its grant is deleted: from then on
   it is given no download link for that file, like anyone it was never sent to.
2. The others keep their grants, and download it when they come — until it expires,
   24 hours at most, the longest a message may wait (D8).
3. When the last grant goes, the file goes: the record, and the bytes, at once — not at
   expiry. A link still unexpired then finds nothing (404).

- **What cannot be taken back: a link already handed out.** A presigned URL cannot be
  cancelled on S3, so a receiver that asked for a link just before acknowledging can use
  it until it expires. That is why links are short — 2 minutes — while files are not:
  the link's lifetime bounds that window. After the last receiver, the bytes are gone,
  and no link finds anything.
- **What stays, for those waiting, is ciphertext** under a random id. Without the key,
  which only ever travelled in messages, and without a grant, which is what a link is
  given for, the bytes are of no use to anyone.
- **The file travels in the message.** A message's payload can carry a file: its id, key,
  check value, size, and a name and type (`FileAttachmentSchema`, `tc-protocol`). The
  message itself behaves exactly as before — stored while the receiver is offline,
  fetched when it connects, deleted when acknowledged; the file waits on its own grant.
  A client that does not know files ignores the attachment and shows the text.
- **Acknowledged when kept, not when read.** A message is acknowledged as soon as the
  app has it (D9); its file only once it is downloaded, verified and kept — a file that
  does not verify is not acknowledged. The cost, accepted for now: if the app closes
  between the two, the message — and with it the key — is gone, and the file with it;
  it expires unread. Acknowledging a message that carries a file only once the file is
  kept would fix it, at the price of a message coming twice if the app fails mid-way.
- **One upload, several receivers.** `upload_link` takes up to 50 receivers, all
  contacts; the sender sends each the key in a message of its own — cheap, the file is
  not encrypted again. Groups use the same, with one key for all of them (D29).
- **Removing a contact** ends each one's grants for the other's files; a file nobody
  else is waiting for is deleted at once (D5).
- **The backend tells nobody** (D14): the answer to `file_ack` is the same whatever
  there was to release, and the sender hears nothing of it. Who has the file, the
  sender learns from each receiver's device, one by one, in file receipts (D26).
- **On DynamoDB:** the file at `FILE#<id>`, naming its receivers; a grant per receiver
  at `DEVICE#<to>`, `FILE#<id>` — written in one transaction. Releasing deletes the
  receiver's own grant first, then looks for the others': of two receivers releasing at
  once, whichever deletes last always sees that nobody is left. Both may, and the bytes
  are then deleted twice — harmless; what cannot happen is that neither does.

**From the terminal:** `cli send-file alice --to BB --to CD ./photo.png` encrypts once,
uploads once, and sends each a message carrying the file; `cli chat` saves the files it
receives in `.tc/received/<name>/`, then acknowledges them. `npm run
simulate-file-exchange` keeps one person offline while files are sent to her, and
follows one shared file from upload to deletion.

**On the phone** (`mobile-app`): a "File" button in a chat lets the person choose a
file; it is encrypted on the phone, uploaded, and its key sent in a message. A file
received is downloaded, verified, decrypted and kept, then acknowledged; pictures are
shown in the chat, anything else by name and size, and "Open" hands it to the phone.

- **The steps are shared, not the app's:** `sendFileBytes` and `receiveFileBytes` in
  `tc-client` do them in order, on bytes in memory, with nothing of a platform in them —
  tested on Node against the local server. The app only chooses, keeps and opens files.
- **In memory, so 25 MB at most** (`FILE_IN_MEMORY_MAX_BYTES`): the file is held whole,
  twice. A larger one is refused before a link is asked for — a receiver has only a few
  (D27). Streaming on the phone, as the CLI does, is not built.
- **Small files come by themselves, larger ones when asked.** Up to 5 MB a file is
  fetched as its message arrives; above, the person presses "Get it". Nothing large is
  downloaded unasked.
- **Kept until the app closes, like messages** (D9): in the app's cache, emptied at
  every start. To keep one, the person opens it and saves it elsewhere.
- **The name is the sender's, made safe** (`safeFileName`): never a path. The type is
  the sender's word too; only a few picture types are ever shown as pictures.
- **A failed download can be tried again** while the app is open — the key is in memory
  — within the links a receiver is given (D27). Closed, the app has no key left: the
  message was deleted when it arrived (D9). The cost named above still stands.

**Not built:** taking back a file not yet received (D17); files larger than memory on
the phone.


## D25 — Files on S3: one presigned PUT of an exact size, no multipart

`S3FileStorage` (`ws-backend/lambdas/src/adapters/s3-file-storage.ts`) is the
`FileStorage` of a deployment: files are objects `files/<fileId>` in one private bucket,
and the links are S3 presigned URLs.

- **An upload link** is a presigned `PutObject` with the `Content-Length` in its
  signature: S3 takes exactly that many bytes, and refuses any other length (D22). A
  device knows the size — it encrypted first (D23) — and any HTTP client can use it:
  `curl -T` sets the length by itself.
- **A download link** is a presigned `GetObject`. **Deleting** is `DeleteObject`, which
  succeeds whether or not the object is there, as the contract asks.
- **Making a link asks nothing of S3.** It is a signature made in the Lambda with its
  role's credentials, so a link can do what the role can, and no more: put, get and
  delete under `files/` (`template.yaml`). The role may also list the bucket, without
  which S3 answers 403 for a file that is not there instead of 404. A link signed with
  temporary credentials stops working when they expire, whatever its own expiry says;
  Lambda credentials last far longer than a link's 2 minutes.
- **No checksum in the link.** Since early 2025 the AWS SDK signs a CRC32 checksum of the
  request's body into a presigned `PutObject` by default — of an empty body, when the
  link is made — and S3 then refuses every real upload for not matching it. The client
  is made with `requestChecksumCalculation: 'WHEN_REQUIRED'`, and a test reads the link
  to be sure. Integrity is the check value's job (D23).
- **Signed as of the storage's clock,** like the local storage's links, so `expiresAt`
  is when S3 will refuse them.
- **The bucket** (`infra/s3`): public access blocked, encrypted at rest, no versioning —
  with it, a deleted file would live on as an older version, and D24's "deleted once
  everyone has it" would be false — and a lifecycle rule deleting `files/` after a day,
  for files whose receivers never all had them. Bucket names are global: the name is a
  parameter of the SAM template (`FilesBucket`), never with an account id in it.

**Tested against a local S3 that checks what S3 checks.** The contract that the local
storage passes (`test/file-storage-contract.test.ts`) runs on S3 too, against S3Proxy — a
Java server speaking the S3 API, with authentication on, everything in memory
(`local/s3proxy.ts`). Of the local S3s tried, it is the one that refuses a link with a
wrong signature, an edited query, the wrong method, an expired date or the wrong length.
s3rver accepts a wrong signature; moto does too, and with its authentication on, fails on
any presigned URL. Its jar comes from Maven Central, pinned by its
SHA-256: `npm run s3:download`, once; Java 17 or later runs it. The tests that start it
are `*.s3.test.ts`, run by `npm run test:s3` — not by `npm test`, which starts no other
process — and fail, saying what is missing, without it.

- **Time is real in the contract,** since S3 checks expiry against its own clock: a link
  made "a minute ago" is signed with the clock set back. Expiry to the second is tested
  on the local storage, whose clock a test can hold.
- **What no server is needed for** is tested without one: the links' shape, their signed
  length, no checksum, the signing date (`test/s3-file-storage.test.ts`).
- **The whole system** runs on it too: `npm run simulate-file-exchange` against a server
  with `TC_S3_ENDPOINT` — shared files, an offline receiver, nine refusals, and an empty
  bucket at the end; so does its test.
- **What this does not prove:** AWS itself — IAM, host-named buckets, the lifecycle rule.
  The template and the bucket are written, not deployed; nothing here has run on AWS.

**No multipart upload, and why.** S3's multipart upload sends one object as parts — 5 MiB
to 5 GiB each, up to 10,000 — each its own request, then joins them. With presigned URLs,
the backend starts the upload, presigns a URL per part, and completes the upload once the
device reports every part's ETag. It plays no part here:

- **Every file fits in one PUT.** A file is at most 5 GiB (`FILE_MAX_BYTES`), S3's limit
  for a single PUT — chosen so, in D22.
- **One PUT is one link, with its size enforced.** Multipart needs a link per part, each
  with its own length, an upload id the backend keeps, a new frame for the device to say
  it is done (with the parts' ETags) so the backend can complete it, and a lifecycle rule
  to abort the ones left half done — which are invisible, and billed.
- **Streaming does not need it.** The device encrypts as it reads, straight into the one
  PUT, whose length is known beforehand (`encryptedFileSize`). Parts would have nothing to
  do with the pieces of D23: those are sealed for integrity, whatever carries them.
- **Most chat files are smaller than one part's minimum,** 5 MiB: a photo would be one part.

What would make it worth having: **large files over mobile networks.** A single PUT that
fails at 90% starts again from nothing; with parts, only the part that failed is sent
again, and parts can go side by side. And files over 5 GiB. Nothing here stands in its
way: the encrypted size is known before anything is sent, so a link per part can sign
each part's length; a part is a byte range of the encrypted file, and the check value
covers the file however it travels. Sending a part again means having its bytes again —
keeping the encrypted file until the upload completes, or encrypting the range again with
the same key and nonce prefix, which gives the same bytes. Downloads need none of it: a
presigned GET takes a `Range` header (tried on S3Proxy: 206, the rest of the file), so a
download can resume where it stopped.

## D26 — Read receipts: said by the reader's device, believed only for what was sent to it

A person sees when a message they sent was read — even if they were away for days. The
reader's device tells the sender's, in a small encrypted message of a new type, `read`,
naming the messages it saw. The sender's device believes it only for messages it
recorded sending to that very reader, and marks those read.

**A receipt is a message the backend cannot read.** It goes in an ordinary `send`,
encrypted for the sender alone (D2); inside, instead of a text, `{ v: 1, type: 'read',
ids: [...] }` — the ids the backend gave the messages (`ReadPayloadSchema`,
`tc-protocol`). Only between contacts (D19), deleted once acknowledged (D9), delivered on
`fetch` (D15), like any message. Up to 100 ids (`READ_MAX_IDS`); more go as several.

**The sender keeps, for each message id, who it was sent to.** Its `SentBook`
(`tc-client/src/sent-book.ts`) records every message it sends — the id the backend gave
it, the receiver, the time — and never a receipt. A receipt from X counts only for ids
recorded as sent to X, and taking them out of the record is what reports them: each id
counts once, then is gone. Anything else in a receipt is ignored.

- **Kept across restarts,** since a receipt may come days later: the CLI's
  `.tc/<name>.sent.json`, the phone's secure storage. Ids, receivers and times only —
  never what a message said, which still exists only in memory (D9). Still, it is a
  record on the device of who was written to, and when: the last 1000 messages in the
  terminal, 200 on the phone, the oldest forgotten first, each gone once read, and all of
  a contact's gone when the contact ends (D21). The CLI's file is read afresh for each
  operation: a chat and a `cli send-file` run beside it both write it, and one that kept
  what it read first would ignore receipts for what the other sent — and write over its
  records. Two writing at the very same instant can still lose one record; that
  message's receipts are then ignored. The phone's app is alone with its record.
- **Small writes.** The phone's secure storage takes small values (about 2 kB) and is
  slow to write, so the record is a ring of pages of 8: a message sent costs one page and
  a counter, whatever the capacity. A receipt for a message pushed out of the ring is
  ignored like any unknown id.
- **Recorded as the backend's answer is handled,** before any later event: a receipt
  handled after a send always finds it. And `send` frames go one at a time, each after
  the answer to the one before: the answer, `sent`, carries only the new id, and frames
  are handled independently on the backend, so two in flight could be answered the other
  way round — recording each message under the other's id. The cost: a round trip
  between two messages sent back to back.
- **Considered and dropped: a mark in each message** — its time, sealed with a key only
  the sender has, handed back in the receipt — so that the sender would need no record.
  It cannot name the message: the id is the backend's, given after the message is
  encrypted. So a reader could pair one genuine mark with any id, or with many, and have
  messages never sent reported as read.

**What a receipt cannot do** — each a test in `tc-client/test/e2e.test.ts`:

- **Come from a stranger.** It is believed only from a key in the device's own contact
  book (D20), whatever the backend says; from anyone else it is neither believed nor
  acknowledged, like any message. Its sender is the one who encrypted it (D2): the
  backend cannot pass one off as someone else's.
- **Mark read a message sent to someone else.** C names a message A sent to B: nothing
  changes for A — nothing reported, and the record stays, so B's own receipt still counts.
- **Mark read a message never sent.** An id A never sent, or one already reported, or
  pushed out of the record, matches nothing: nothing happens.
- **Answer a receipt.** A receipt is never shown, so it is never read: no device sends a
  receipt for one, and a receipt's own id is never in a sender's record, so one naming it
  counts for nothing. Receiving a receipt sends nothing at all — two devices cannot bounce
  receipts back and forth.
- **Be taken back by the one who read.** `unsend` — the CLI's `> delete`, the phone's
  "Take back" — takes back messages only: the backend keeps a lasting message whatever
  its sender asks, by id or with the rest, and answers nothing either way (D17). So
  reading A's message, then deleting everything sent to A while A is away, still tells A.
  What does delete a waiting receipt is what deletes everything between two: ending the
  contact (D21) — for both, not something to do unnoticed.
- **Count twice.** A receipt delivered again (live, then on `fetch`; or after its
  acknowledgement was lost), or a new one naming the same ids, finds their records gone
  — after a restart too. Likewise a *message* delivered again after a lost
  acknowledgement is not shown again, nor said to be read again (D9): that is the network,
  not the sender misbehaving.

**Files get a receipt of their own, once downloaded.** A message that carries a file
(D24) is read like any other; its file, once downloaded and kept, is said to be had in a
second receipt, `{ v: 1, type: 'downloaded', ids }` (`DownloadedPayloadSchema`) — sent
the same way, encrypted by the receiver for the sender alone, `lasting`, and, in the
terminal, at `> seen` — or, with `--with-receipt`, as soon as the file is saved; on the
phone, as soon as it is verified and kept. So the sender sees who has
a file, one receiver at a time: "BB has [file: plan.png]", then "CD has…", as each
downloads it. For now only the happy path is handled — a download that fails says nothing.

- **By message, never by file.** A file has one key, shared by everyone it was sent to
  (D23), and one id: whatever could be said with them, any receiver could say for any
  other. So a file receipt names the message that carried the file *to that receiver* —
  one message per receiver, each with its own id — and is encrypted with the receiver's
  own key, not the file's. The sender's `SentBook` records which messages carried a
  file, and believes "downloaded" only for those, from the receiver each was sent to,
  once. Another receiver naming someone else's copy, or the file's id, gets nothing.
- **Reading is not downloading.** One never counts as the other: a message with a file
  is awaited read once and downloaded once, and its record goes once both have come. A
  file receipt for a message that carried no file counts for nothing.
- **The same rules as read receipts** (below): only from the device's own contacts,
  never for ids not sent, never twice, never answered with a receipt, never taken back
  by `> delete`, gone with the contact.
- **A client with either `onRead` or `onDownloaded`** takes every receipt; one with
  neither leaves them on the backend.

**It waits until it is collected — no 24 hours.** The frame says `lasting: true`, and
the backend keeps that message without an expiry: no `expiresAt`, no `ttl`, no sweeping
(D8, D16). It goes when the sender's device acknowledges it, or when the two stop being
contacts (D21, which deletes everything between them) — and not otherwise.

- **What the backend learns:** that this message is to last. Only read receipts are
  sent so, so that says "probably a receipt". Not which messages it names, nor anything
  else in it. A message cannot outlive its day without the backend being asked to keep
  it; this is the price of waiting longer. The backend could already guess from timing
  and size — a small message from B to A soon after A's reached B — which is metadata it
  has anyway: content is private, this is not (`PROJECT.md`).
- **Only receipts last.** A device that receives a *message* asked to last does not show
  it — a message never outlives its day (D8) — and acknowledges it, so it does not wait
  forever.
- **Storage with no end date.** A device that never comes back leaves its receipts in
  the table for good — at most one per batch of its messages someone read. A contact
  could, with a modified client, send lasting messages without end to someone who never
  connects; removing the contact deletes them. Nothing caps them yet: a cap per contact,
  silently dropping the oldest, would need no answer that says anything (D14).
- **A client with nobody listening for receipts leaves them on the backend,** as it does
  messages: `cli contacts`, say, which connects and listens to nothing, must not use up
  what the next chat would show.

**Acknowledged is not read.** `ack` (D9) says the device has the message, and deletes it
from the backend; `read` says the person has seen it. When that is depends on the screen:

- **Terminal:** as on the phone, the person says when something was seen. `cli chat`
  acknowledges a message as it arrives, and prints it; the receipts go when the person
  types `> seen` — for everything printed, and every file saved, since the last time, at
  once, over the websocket like `> delete`. What is never said to be seen is never said,
  even when the chat closes. With `cli chat --with-receipt`, printed is seen and saved is
  downloaded, by themselves: those printed together, such as what was waiting when it
  connected, in one receipt per sender, a tenth of a second after the last; and before
  the chat closes, however soon. Either way the sender's chat prints which line,
  `> read: "see you at 8"`, or, for messages sent from an earlier chat, who read them and
  when they were sent — the text is not kept anywhere: `> read by BB: your 2 messages
  sent today at 09:10`.
- **Phone:** acknowledged as it arrives, as before; read only once it is on screen — the
  thread open, the app in front, most of its bubble in view for half a second (FlatList's
  viewability). A message scrolled out of view, or behind the lock screen, is received
  but not read. The sender's bubble then says "read" instead of "sent"; for one sent
  before the app was last opened, a line in the thread says who, and the same as the terminal.
- **The reader's side** checks too: it reports only messages it received from that
  contact, each once.

**Still not covered: a reader offline.** A receipt is sent by the client that received
the message, while it is connected. The terminal prints only while connected, so it
always can. The phone connects with a new client each time, and one that received a
message before a reconnection cannot report it afterwards; nor can a phone that reads
while offline. A message read then is never reported.

**An older client** cannot read a receipt: it neither shows nor acknowledges it, and it
waits on the backend. All the clients are in this repository, and know them.

**Not decided yet:** turning receipts off. Everyone sends them for now; a setting not to
— and, as usual elsewhere, then not to see other people's — is open.

**Played end to end:** `npm run simulate-receipts` — five people, and the awkward cases
one after another: the sender offline when it is read, the receiver offline when it is
sent, closing and reopening, `> seen` forgotten, `> delete` before and after, one file to
three, `send-file` beside an open chat, two reading each other at once, a contact removed
while receipts wait. Then every message is checked: shown, exactly one read receipt; not
shown, none; a file had, exactly one file receipt per receiver; once the contact ended,
nothing. It found the CLI's record read once and kept (above), now fixed.

Built in `tc-protocol` (the payloads, `lasting`), the backend (no expiry for what lasts,
both stores), `tc-client` (`SentBook`, `markRead`/`onRead`, `markDownloaded`/
`onDownloaded`, one `send` at a time), the CLI (its record beside the profile, `cli chat`
and its receipts, `cli/src/chat-receipts.ts`), and the phone (its record in secure
storage, the thread; a file receipt is sent once a file is verified and kept, and "they
have the file" shown under one sent).

A third kind of receipt, for a group invitation seen, is in D28; it follows these rules.

## D27 — Download links are few and short: what a download can cost is bounded

Every byte downloaded from S3 is paid for. A download link cannot be made single-use or
counted by S3: once handed out, it works any number of times, for anyone holding it, until
it expires. So what the backend can limit is the links it hands out.

**The hole this closes.** Before, a receiver could ask for a download link as often as it
liked, each good for 2 minutes. Two devices that are contacts — both can be one person's —
could upload a file and download it in a loop, at the deployment's expense, without limit.

- **3 download links for one receiver and one file** (`FILE_DOWNLOAD_LINKS_MAX`): one, and
  two more for a download that failed. The count is kept on the receiver's grant (D24) —
  `Store.countDownloadLink` — and never goes back. A fourth is refused with
  `file_invalid`, like every other refusal, without saying why. Only a link really given
  is counted: asking for someone else's file, or one from a former contact, uses up
  nothing.
- **A download link lasts 30 seconds** (`FILE_DOWNLOAD_LINK_TTL_SECONDS`), less if the
  backend's setting for links is shorter, never past the file. Enough, because a storage
  checks a link when the download starts, not while it runs: a large file started within
  30 seconds finishes. An upload link keeps its 2 minutes.
- **Counted without a race.** On DynamoDB the count is written only from the value just
  read (`links = :given`): of two links asked for at the same moment, one may be refused,
  but two are never given for one counted. The same tests run on both stores.

**What is left, and known.** Within its 30 seconds a link can still be used again, as fast
as the holder's connection allows: for one receiver and one file, three such windows. And
nothing yet limits how many files a device may send, or their size below 5 GiB (D22): a
quota per device, and an alarm on the deployment's bill with a switch that stops file
links, are not built. Closing it completely needs something in front of S3 that counts
requests — CloudFront with signed URLs and a rate rule — or downloads through a server of
ours, which D22 avoids.

## D28 — A group exists only on its members' devices; each device checks it, and the creator is told

A group is people who have all met each other: every member is a contact of every other
(D1, D5). A message to a group is one ordinary message per member, encrypted for each (D2),
so the backend is the same gateway as ever: **no group frame, no group record, no new
route (D7), nothing in the table (D16).** The backend never learns that a group exists,
who is in it, or what it is called.

**The question: can this group be created?** It depends on who has met whom — and the
creator, who only knows its own contacts, cannot see whether B has met C. Ways to find out:

- *Ask the backend.* It holds contacts (D5, D19), but is the wrong place. (1) It may not
  have them: it can lose its data (D21), and contacts may one day not be kept there at
  all. (2) It is not trusted with this: each device trusts only the keys met in person,
  its own book (D20); an answer from the backend can only be believed for something the
  device can check itself. (3) The backend would learn a group's members, which it knows
  nowhere else.
- **Chosen: every device checks its own book, and says so to the creator.**
  - **The creator** invites only its own contacts (`NotAContact` otherwise, before anything
    is sent, D20). That is all it can check.
  - **Each invitee** checks that it has met everyone else in the group, and that its own
    tag and the creator's are in the list. Only it can.
  - **An invitee that has not met everyone tells the creator, by itself** (a
    `group_answer`, below). Not the person's choice: it is a fact about the group, and the
    creator must not be left in the dark about the group it made.

The backend's existing check on `send` (D19) stays as a second one — a group message to
someone who is not a contact is refused like any other. It is not relied on: it may know
less, or more, than the device.

**What the invitation holds, and does not.** An invitation (`GroupInvitePayloadSchema`,
`tc-protocol`) is an ordinary encrypted message: `{ v: 1, type: 'group_invite', id,
members }`. `id` is chosen by the creator's device (16 random bytes), not the backend: a
group is named by its creator and this id together. `members` is everyone — creator and
invitee included — **by tag, never by device id**: `groupMemberTag(creator, id, member)`,
a hash (`tc-crypto`). A device finds the members it knows by computing their tags — and
cannot read the others, only count them. So an invitation introduces nobody to anybody:
a device id is a key exchanged in person (D3), and B is not handed C's because both are
A's contacts. The result on a device is `GroupInvitation` (`tc-client`): creator, name,
its name (below), the members it knows, how many it does not (`strangers`), whether it is in the list
(`listed`), and `joinable` — in the list, the creator in it, no stranger.

**The answers** (`GroupAnswerPayloadSchema`): `{ v: 1, type: 'group_answer', id, answer }`, encrypted
by the invitee for the creator alone, in an ordinary `send` — not `lasting`, so it expires with
the invitation and asks nothing special of the backend (D26). Three values:
- `cannot_join`, **by the device itself**: the invitee is `listed` and has not met `strangers > 0`
  of the others. It names nobody: not who, nor how many. A fact, not a choice. An invitation that
  does not list the invitee is nobody's business and gets no answer. The invitation is
  acknowledged once this answer is on its way (D9): if the connection fails first, it comes again
  and is answered again; if the backend refuses it (`not_a_contact`) there is nothing to retry.
  `TcClient.close()` waits for answers on their way.
- `join`, **by the person** (`cli join`, `TcClient.join`): yes. Only to an invitation the device
  holds, still waiting for an answer — not answered, not over, not a day old — from a creator
  that is still a contact, and that the device can still join: it has met everyone in it *as its
  contacts are now*. Otherwise `GroupRefused` and nothing is sent.
- `decline`, **by the person** (`cli decline`): no. A choice, told to the creator as one — not as
  "cannot join", which is a fact. All or nothing: the group then cannot be created. A person can
  decline a group they could not have joined.

One answer, once: it is **claimed before it is sent** — the invitation moves from `invited` to
`joined` or `declined` — and given back if it could not be sent (not connected), so two at once
cannot both go, and the first stands; the creator too counts only the first answer from each
invitee (below).

**The creator's side: a pending state, then an ending** (`ProposalBook`,
`tc-client/src/proposals.ts`). An answer is not instant: an invitee may be offline for a day. So
`createGroup` records the proposal first — id, time, who was invited — and it is **pending**.
All or nothing:
- **created**: every invitee has joined. Final. The creator writes the group in its own
  `GroupBook`, and tells each invitee (below).
- **cannot be created**: one cannot join, or declines, or *cannot be asked* — the backend
  refused the invitation (`not_a_contact`, D19), or a failure stopped it being tried — or stops
  being a contact (D21). Final, even if that person goes, and whoever else answers. (Until now
  the backend's refusal left the group pending for ever; it is the group that cannot be made,
  since that person will never be asked. The creator sees `unsent`, and those already asked are
  told at once.)
- **expired**: a day with neither; the invitations are gone from the backend.
- An answer is believed **only for a proposal recorded here, from someone invited to it, once —
  the first from each, of any of the three** — the rule read receipts follow (D26). A `join` is
  ignored once the group cannot be created, or a day has passed; anything is ignored once it is
  created. `cannot_join` and `decline` are recorded whoever else has said so: the creator learns
  who. Unbelieved answers are acknowledged and ignored; one that asks to last is too.
- Kept like the `SentBook`, in small values (`record-store.ts`): ids, time, device ids, and what
  each invitee did — the last 40 proposals, for two days: a day for the invitation to be
  delivered, a day for the answer to come back. Read afresh for each operation, so a command and
  a chat side by side on one profile see each other's writes.
- `onGroupStatus` tells an app each answer as it is believed — the group as it stands, who said
  it, and what (`cannot_join`, `declined`, `joined`, `seen`, and `created` after the last join);
  a client without one leaves answers on the backend, like receipts. `groups()` lists the
  proposals with their state.

**How a group ends: the creator says so to each member** (`GroupResultPayloadSchema`, `{ v: 1,
type: 'group_result', id, result }`, encrypted for each, an ordinary `send`, not `lasting`):
- `created`, with **the list the group was made of** — the same tags as the invitation. A member
  compares it with the invitation it joined, tag by tag, in order, and ignores the message if
  they differ.
- `cancelled`, to every invitee who does not know already — not to those who said they cannot
  join, declined, or were never asked — so that **those who joined are not left waiting**.
Sent by the creator's device when an answer, or the end of a contact, settles the group — a
moment later, so that answers that came together are all in, and nobody is told what they are
about to say themselves — and again at the next connection for those not yet told
(`settleGroups()`): each invitee is told once, the backend taking the message being what is
recorded (`told`). Never from inside the handling of an event, whose own replies that queue has to
handle.
- **A member believes it only from the creator of an invitation it holds, once.** `created` only
  if it joined, and only with that list; `cancelled` whatever it was waiting for. From anyone
  else, for a group it was not invited to, asked to last, or for one it did not join — ignored,
  and acknowledged (tests in `group-join.test.ts`).
- If `created` finds someone this device met is no longer a contact, the device is not in the
  group it was told of, and ignores it: the open problem of a contact removed in a group, below.

**What each side learns.**
- The backend: a message was sent. The same envelope as any other, as many as invitees;
  an invitation or an answer cannot be told from a message, by size, shape or route (tested).
- **The creator learns that an invitee has not met everyone else — decided, knowingly.**
  It is told which invitees said so. With two invitees, "cannot be created" says exactly
  that B and C have not met; a creator could so ask about any two of its own contacts, and
  map who knows whom among them — something neither told it. We accept this: it is about
  people who are the creator's own contacts, the group could not be made otherwise, and
  the creator being told why is better than the creator guessing. What stays private: who
  the invitee has not met, and how many. It is not deniable any more: "cannot join" is
  a fact and not a choice, which is why declining (a choice) is a different answer.
- An invitee that cannot join: how many people it has not met, and who it has; and that the
  creator is being told so — the CLI says it. Not their device ids, not anything else.

**Like a message, in every way that matters.** Invitations are sent with `send`, not
`lasting`: they wait at most 24 hours (D8) and a proposal nobody answered is gone.
Acknowledged once handed to the app (D9); left on the backend if no one is listening
(`onGroupInvite`), so the phone app — which does not listen yet — does not consume them.
Shown only from a contact (D20). Recorded in the `SentBook` as an invitation, for the
receipt below — and so, unlike a message, awaited as *seen* and never as *read*. An older
client cannot read one: it neither shows nor acknowledges it, and it waits (D26).

**The invitation seen: a third kind of receipt.** Acknowledging (D9) says the device has it
and lets the backend forget it; it does not say a person saw it. For an invitation the
creator needs the second: a group waits on people. So the invitee's device sends a receipt
when the person says they saw it (`markInvitationSeen`): `{ v: 1, type: 'group_seen', ids
}` (`GroupSeenPayloadSchema`), encrypted for the creator alone, in an ordinary `send`.
- **The rules are D26's, by message — never by group.** Each invitation is a message with
  an id of its own, so the receipt names those ids. The creator's `SentBook` records each
  invitation as sent — id, invitee, time, the group's id — and believes a `group_seen` only
  for an id recorded as an invitation sent to that very sender, once. A read or file receipt
  naming an invitation counts for nothing, and a `group_seen` naming a message that was not
  an invitation, or one sent to someone else, likewise (tests in `group.test.ts`,
  `sent-book.test.ts`). The record goes with the contact (D21). What the creator does with
  it: marks that invitee *seen* in the proposal (`ProposalBook.markSeen`), which settles
  nothing — the group stays pending — and tells the listeners (`onGroupStatus`, `seen`).
- **When is the person's to say**, as for read receipts: the terminal at `> seen` — or as
  printed, with `--with-receipt` — the phone once the invitation is on screen. Never when it
  merely arrives. It is independent of the automatic `cannot_join` above: that is the
  device's own finding, this is the person's.
- **Not `lasting`, unlike read and file receipts.** `lasting` is a flag on the `send`
  frame that tells the backend to keep that message without its 24 hours, until the
  receiver acknowledges it (D8, D26); read receipts use it so that a sender who was away
  for a week still hears. An invitation lives a day, so a receipt that outlived it would be
  of no use; leaving it out also spares the backend one more kind of message that waits for
  ever, and one more thing it can guess ("probably a receipt").
- **Revealing activity needs a decision (D14): decided.** The creator learns that the
  invitee's person looked at the invitation, and roughly when. Same as read receipts, with
  the same limit: only when the person says so. A setting to turn receipts off is still open
  (D26) and will cover this one too.

**Size.** **At least 3 people**, the creator and two invitees (`GROUP_MIN_MEMBERS`): with
one invitee it is a conversation. `createGroup` refuses fewer before anything is sent
(`GroupRefused`), and the protocol does not take an invitation that lists fewer. **At most
51**, the creator included (`GROUP_MAX_MEMBERS`), so that a file for the whole group —
everyone but its sender — always fits one upload (`FILE_MAX_RECEIVERS`, D24).

**The name of a group: everyone's initials, or nickname, joined by " - ".** Nobody chooses
one, and the protocol carries none: a group called `AZ - BB - CD` is named by its members,
on each device, from that device's own names for people (D13) — the nickname it gave a
person if any, their label otherwise (`BB2` for a second `BB`), and its own person's
initials for itself (`setOwnInitials`; "You" until set). Listed in the creator's order: the
creator, then the invitees as it gave them, so the same group reads in the same order
everywhere but may be spelled differently, as one person is: Alice's `AZ - Bobby - CD` is
Bob's `Coach - BB - CD`. (`groupNameOf`, `tc-client`.)
- **A member this device has not met is `?`**, in their place: `AZ - BB - ?`. An invitee
  that cannot join sees exactly how much of the group it knows, and nothing
  more of the rest — no device id, no initials, not even a name in the list.
- **It follows the names.** Give a member a nickname and the group's name changes on this
  device; a member who stops being a contact leaves it, and the proposal (D21). A group's
  name is never stored — a proposal holds device ids only.
- **It is long with many members, and that is accepted** for now: at 51 people of two
  letters it is about 250 characters. What the app shows of a long one is for the app to decide.

**All or nothing is a choice for now, and probably the worst experience.** One person
who has not met another blocks everybody; the invitees who could join are not told the
group failed — their invitation just expires — and the creator has to start again without
someone. To come back to: letting those who can join form a smaller group, telling the
others that it failed (a cancellation the invitee can act on, or an `unsend` of what is
undelivered), and helping the creator see whom to leave out.

**What an invitee's device keeps** (`InvitationBook`, `tc-client/src/invitation-book.ts`; once
decided, now built). The app's screen does not fade an invitation as it does a message (D9): it
stays until the person answers it or it is a day old. But the backend forgets it on
acknowledgement, so the device **keeps the invitations it holds** — creator, group id, the
message that carried it, when it came, the list of tags, and where it stands — in its own storage.
A conscious exception to "only in memory" (D9): a request for an answer, not something said; no
message text. Not what it says: the name and whether it can be joined are worked out when asked,
from the tags and this device's contacts as they are then. Only an invitation that lists this
device, and that it can join or has found it cannot, is kept — and one group once, whoever sends
it again. `invited` → `joined` / `declined` (the person) → `created` / `cancelled` (the creator's
word); or `cannot_join` at once; `expired` once a day has passed without either. Kept for two
days; a contact that ends takes its invitations with it (D21).

**What a device knows of its groups** (`GroupBook`, `group-book.ts`): a group that was *created*
— for the creator when the last invitee joined, for a member when it is told so — the invitation
and the proposal becoming what lasts: the creator, the id, and everyone in it **in the creator's
order, this device included** (the name needs it), by device id, all people met in person (D20).
No name, made when shown, from this device's own names for people. Nothing else, and no expiry:
a group lasts. A contact that ends leaves its list, quietly (D21), and a group whose creator
goes stays and no longer says who made it; a group left with one other person is gone. Kept in
small values, read afresh. `establishedGroups()` lists them; `cli groups` prints them.

**A contact ends, in a group that exists: the one who removes leaves — unless they made it** (D21).
Whichever of two members removes the other:
- a member who did **not** make the group **leaves it**: out of its book, as the other is
  from the list of every member who is told;
- the **creator stays**, and the contact it removed is **taken out**.
The others are told, each, by the device that did it — `removeContact` sends, before it returns,
a `group_exit` (`GroupExitPayloadSchema`) to every other member of each group the two shared: no
`member` — *I leave* — from a member; with `member`, a tag made as an invitation's are, — *I took
that one out* — from the creator. The one removed is not told: no longer a contact (D21). A member
who hears believes it only for a group it is in, with the sender in it; and a removal only from
the group's **creator**; anything else, a tag of no one, the creator "removing" itself, one asked
to last, is ignored (tests in `group-join.test.ts`). The one taken out finds it from the contact
ending: if the creator removed it — now, or while it was away — it is out, quietly, with no word
printed (`onGroupChange` says `taken_out` to an app that listens). A group with one other person
left is gone; with two, still a group.
- **What the others learn:** that a member left, or was taken out — so that someone in the group
  removed a contact, or was removed, without saying which. A member who leaves a group because it
  removed someone shows it to every co-member. Accepted: the group cannot stay as it is, and
  those left in it must know who is in it to write to them.
- The remover's device decides from **the groups as they were before it removed**, so that
  another process of the same device — a chat open beside `cli remove` — told of the same ending
  cannot change what it does; each change to the book is idempotent.
- **Not reliable yet:** a notice that could not be sent (not connected) is not sent later; the
  others keep the member in their list until they learn otherwise. Retrying, as a creator does for
  how a group ended (`settleGroups`), is for later.
- A contact that ends **before** the group is created still makes it impossible to create it
  (above), and cancels it for those waiting.

**Not decided, for the next steps:**
- *One creator, several lists (solved by a check at creation, D29).* A creator that sends each invitee a different list can still
  make each believe in a different group: the `created` message only proves, to one member, that
  the list it joined is the one it is told of. Members must be able to compare what they accepted
  (a hash of the list in every group message) before the group is trusted as one.
- *A backend that lacks a contact.* A member's message to another is refused by the backend
  (D19) if it does not have them as contacts, even though both devices do: a group member would
  silently miss messages. The sender can see `not_a_contact` (its own information); what the
  group does with it is to decide. The simulation creates such a group on purpose.
- *A member who leaves while the others are away* does not tell them until they are reached; see above.
- *A member away for a day after the group is created:* it is told by a message that waits a day
  like any; later, it is `joined` and then `expired` on that device, and is not in a group the
  others are in.
- *All or nothing is the worst experience:* one person who has not met another, or says no, and
  nothing is made. Letting those who can form a smaller group, and helping the creator see whom
  to leave out, is for later.
- Leaving a group; messages to a group: D29. Adding members: not done, on purpose. The app (which listens for none of this).

**Built:** the CLI's `group-create`, `groups`, `invitations`, `join` and `decline`, and the
invitation, the verdict, `> seen` and how a group ended in `cli chat`; `TcClient.createGroup`,
`join`, `decline`, `invitations`, `establishedGroups`, `settleGroups`, `onGroupInvite`,
`onGroupStatus`, `onGroupResult`, `markInvitationSeen` and `groups`; `examineInvitation`; the
`ProposalBook`, the `InvitationBook` and the `GroupBook`, on one small record store; the third
`SentBook` kind; the payloads and the tags. Nothing in `ws-backend`. Tests:
`tc-client/test/group.test.ts`, `group-join.test.ts`, `proposals.test.ts`,
`invitation-book.test.ts`, and `cli/test/group-command.test.ts` — including a backend that has lost
every contact, one that believes two people have met when they have not, and answers and results
that must not be believed.

**Played end to end:** `npm run simulate-groups` — ten people, twenty-three scenes, the happy path
first and to the end: everyone can join, sees it, joins, and the group is created for each of the
four, the same four devices. Then a decline, two who have not met, the ones away (an invitee who
joins when back, a creator who hears the last join late, an app closed before answering), a server
that lost a contact, a contact removed in a group that exists — the one who removes leaves, unless
they made it — and answers and results nobody should believe. Each outcome is checked and
every proposal compared with what it should be; it leaves the profiles — keys, contacts, what was
sent, the groups proposed, the invitations held, the groups they are in — and two proposals waiting
on the server, to open as any of the ten and finish by hand (`cli/README.md`). It shows things
still open: two members of one group read the same on a screen where one of them is the person
itself and the other shares their initials (`Coach - BB - BB`); a lie in an answer is believed,
and kills the group for those who joined; and a group of two devices the server does not know are
contacts is created all the same.

## D29 — After a group is created: one check, a label on messages, a nickname, leaving, deleting

D28 ends with a group that exists on its members' devices. What a group *does* after that is
small, and is built the way the rest is: **the backend still knows nothing of it** — no group frame,
no route, no record (D7, D16). A message to a group is one ordinary message to each member (D28);
what is new is only inside the ciphertext, and on the devices.

**What "a group" is for a message: a context, not a permission.** A message is encrypted for one
person (D2) and that is what lets them read it. `MessagePayloadSchema` gains one optional field,
`group`: the group's **ref** (`groupRef`, `tc-crypto`: the creator's own tag, `groupMemberTag(creator,
id, creator)`, the key the group book already uses). It says "this was said within that group".
- The receiver shows it so if it is in that group **and the sender is in it too** — by its own name
  for it (below). Otherwise it shows the message all the same, with the ref and no name: a group
  it has left, or that was deleted while the message waited, or that it was never in, or that the
  sender only says it is in. Nothing is refused, and nothing is checked of the group on each
  message: the group was checked once, at its creation, and that is all.
- **So a message still waiting when the group is deleted is delivered**, as it would be from any
  contact, and can be read: it was encrypted for the person. Asked whether the backend would still
  send it: yes — it is a message between two contacts, and the backend does not know groups exist.
  The only thing the backend ever deletes because of the end of something is what waits between
  two contacts when they stop being contacts (D21). Nothing else (`unsend`, D17) is asked of it
  when a group ends.
- A client that does not know `group` ignores it and shows the text (older clients).

**The check that the group is one: once, at creation, and only then** (`GroupConfirmPayloadSchema`,
`{ v: 1, type: 'group_confirm', group, fingerprint }`). The problem D28 left open: a creator could
give each invitee a list of its own, each passing the invitee's checks (it is in it, the creator is
in it, it knows everyone), and make each believe in a different group. Only the members can see it,
since they have all met each other, so they compare among themselves:
- **The fingerprint** (`groupFingerprint`): a hash of the creator, the group's id and the members'
  tags, *sorted*, so that the order the creator gave — which only decides how a group reads —
  does not matter; who is in it does. Every member makes it from what it accepted: the same
  for all if the creator gave all the same list.
- **Each member tells each other member its fingerprint, once**, when the group exists for it: the
  creator when the last one joined, the others when told it is created. n(n−1) small messages at
  most, for a group of at most 51, once in the group's life; encrypted for each; not `lasting`.
  Kept in the group book until every member was told (`announced`), and tried again at the next
  connection (`settleGroups`) if one could not be: a member that hears twice compares twice,
  which changes nothing.
- **The receiver compares with its own.** If it has the group, with the fingerprint it stored when it
  created it (the list *as it was accepted*, not as the group has become); if it has only joined and
  was not yet told it is created, with the one of the invitation it holds — so the order in which
  members get the creator's word does not matter. The same: `verified`, told to the app
  (`onGroupChange`). Not the same: **`mismatch`** — the creator told the two different things. The
  receiver leaves the group, quietly on the backend, and says so to the app; and it **answers with
  its own fingerprint** (`reply: true`), so that the other sees the difference too even if its own
  group was dropped before it said anything. Each side then leaves.
- **From someone it does not have in its list** — who has it in theirs — it compares nothing: it
  says its own fingerprint once (`reply`), so that they can see the lists differ. A reply is never
  answered in turn.
- **Believed only for what the device holds:** about a group it is not in and has not joined, nothing.
  A contact who knows a group's id and is not in this device's list cannot break the group by
  sending a wrong fingerprint — only a member it lists can, and a member could always leave: a
  broken group is the safe failure.
- **Not on each message.** Messages do not carry the fingerprint. A member cannot leave anyone
  out after creation (no adding, below), so the list cannot change under the group: what was
  checked at creation is what the group is. Leaving only shrinks it, which harms nobody's security.
- **What it does not do:** it does not show *who* the creator lied to, and it does not prove that a
  member joined when the creator says so: a creator who says "created" to Bob while Carol
  declined leaves Bob with a group Carol does not have, and Carol's check of Bob finds nothing to
  compare (she has none) — the same case as a member who never answers: the group is established
  on each device, and verified only with those who answered. Accepted; `verified` is not
  persisted, so an app shows it as it comes.

**A nickname for a group, on this device only** (`setGroupNickname`). Without one a group is named
by its members, as D28 says. With one, it is what this device's person calls it: kept in the group book
beside the group — never sent, to the other members or to the backend, and not a field of any
payload — at most 48 characters, no control characters, and not what another group of this device
is called. The members' name is still there (`membersName`), and a message in the group reads
`[Climbing]` to the one who named it and `[AZ - BB - CD]` to the others. `cli group-nickname`
needs no connection — it is the simplest way to see that nothing leaves. A nickname goes with the
group: the group is removed from the book, and it goes.

**Leaving, and deleting.**
- **`leaveGroup`**: this device is out of its book, and tells every other member (`group_exit`, no
  `member`, as in D28); they drop it. Anyone can, the creator too — the group stays, and no longer
  says who made it (D28). A member not told — not connected — is not, later: the same
  open problem as D28's. Messages from the others still waiting for this device arrive, said in a
  group it is no longer in.
- **`deleteGroup`**: only the creator. It tells every member (`group_exit` with `deleted: true`, not
  with `member`), and each removes the group. Believed only from the group's creator, for a
  group the device is in. To have it again, make a new one: every member checks it afresh.
- **A group that was left or deleted is not made again by its creator's proposal.** The proposal
  stays `created` for the two days it is kept, and `settleGroups` wrote the group to the book
  from it at each connection: a deleted group would have come back. The proposal now records that
  it was established once (`ProposalBook.markEstablished`). (Found by the simulation, not a test.)
- **Nothing is added to a group.** No adding a member, as decided: delete and make again, or leave.

**A file shared with a group: one key for all, one upload, a grant for each** (`sendFileToGroup`,
`groupUploadLink`; `cli group-send-file`, `> file` in a chat with a group chosen). D23 and D24 already
made this possible — a group only uses it: nothing is encrypted for each member but the message.
- The file is encrypted **once**, with **one key of its own**, and uploaded **once**: `upload_link` for every
  other member at once (at most 50: `GROUP_MAX_MEMBERS` was chosen for it, D28), one object on the server.
- The key — with the file's id and check value — goes to each member in **a message of its own**, encrypted
  for that member (D2), saying which group it was said in. So every member holds the *same* key, and the
  messages differ. A member who leaves still has what it already downloaded, as anyone has what they were sent;
  the key opens nothing else.
- Each member has **a grant of its own** (D24): downloaded, verified, kept, then `file_ack` — after which it is
  given no link again; the file goes with the last. A member offline keeps its grant for a day, as its message
  waits. A contact of the sender who is not in the group has no grant and is refused; a member who left the
  group before the file was sent is not sent the key, and has no grant.
- The receipts are per member (D26): the sender hears from each device that it has the file, by name
  (`> BB has [file: plan.txt]`) — the backend says nothing (D14).
- **One member must not block the rest.** The backend refuses `upload_link` for everyone if any receiver is not a
  contact *as it knows it* (D19) — for a group, one missing contact (D28's "backend that lacks a contact")
  would stop the file for all. `groupUploadLink` then asks the backend whom it has (`backendContacts`) and asks
  again for those; the others are left out and **said so** (`failed`, `not_a_contact`), not sent the key.
  A member whose key message fails after the upload keeps a grant that nobody collects: the file is then
  deleted at expiry, a day at most, not after the last (D8) — accepted.
- **Streaming, and whole in memory.** The CLI encrypts as it reads (files of any size, `FILE_MAX_BYTES`); the
  app and `tc-client` hold the file whole (`sendFileToGroup` in `file-transfer.ts`, 25 MB at most).

**Sending** (`sendToGroup(ref, text, file?)`): one `send` per member, in the roster's order, each
recorded in the `SentBook` as a message to that member — so read receipts (D26) are per person,
as they are for any message, and a file goes with one upload for all (D24, `uploadLink` with
every member; `cli chat` does it). Each can fail on its own: the receipt says who the backend took
it for and who it refused (`not_a_contact`, D19) or could not be reached. D28's open problem of a
backend that lacks a contact is unchanged: the sender sees it for the members it concerns, and
that is all it can be told.

**The terminal has the phone's dropdown**: `cli chat <name> --group <group>` or `--to <contact>`, and
`> to <contact or group>` changes who the next lines go to; everything that comes in is printed,
from anyone, as `< BB [AZ - BB - CD]  text` for a message said in a group. `cli group-send`,
`group-nickname`, `group-leave`, `group-delete`. A group is found by its nickname, by its members'
names, or by four characters of its id.

**What each side learns, added to D28.** The backend: messages to several contacts, in a burst — as
it already sees for any person who writes to several — and, at a group's creation, n(n−1)
messages between the members. It cannot tell them from messages. The members: that the creator
gave them a different list, if it did. Nobody learns a nickname.

**In the web app** (`mobile-app/`, tested in a browser: `npm run test:e2e`, `e2e/groups.e2e.test.ts`).
The group is a destination beside people in the same drawer, shown with the people it reaches; a
message to it is one line in the one thread, with a receipt per person (`sent to BB, CD · read by BB`);
one received says `AZ · in <the group's name on this phone>`, and pressing it chooses the group to
reply to — the person's act, as for a person. A file or picture to a group is `sendFileToGroup` (one key for all, one upload, a member the server lost does not stop the others); a picture is shown in every member's chat, and in the sender's own. The screens: groups (invitations, groups, proposals),
new group, one group (members, nickname, leave, delete). **What the app does not announce**: a member
leaving or taken out (`left`, `removed`), and the check passing (`verified`) — the list of who a
message reaches just follows; it says `deleted`, and a `mismatch`, because those are what the person must
know. Removing a contact **asks first** which groups it would leave and which it made (`previewRemoval`),
and says the others in them are told — D28's rule, unchanged, now told to the person before and
not only after. `GroupView.madeByMe` says whether this device can delete a group (`creator` is about
the others). The name of a group follows its members (D28), so it changes when one goes: a nickname is
what keeps it.

**Not decided, for later:**
- *Verified persisted.* A group is established on each device and verified only with those who
  answered; whether an app should show "checked with everyone", and what it does for a member who
  never answers, is for the app.
- *A member that cannot be told of a leave or a delete* — still not retried (D28).
- *The creator being the only one who can delete* — another member who wants the group gone
  leaves it; it cannot end it for the others.
- *A smaller group instead of all or nothing*, and the app (D28).

**Built:** `TcClient.groupUploadLink`, `backendContacts`, `sendToGroup(…, { skip })`, `sendFileToGroup`; the CLI's
`group-send-file` and `> file` in a group (`cli/src/file-transfer.ts`); scene 25 of `simulate-groups`. `TcClient.sendToGroup`, `setGroupNickname`, `leaveGroup`, `deleteGroup`, `send(…, group)`;
`onGroupChange` with `deleted`, `verified`, `mismatch`; `IncomingMessage.group`; the payloads and
`groupRef`, `groupFingerprint`; the `GroupBook`'s fingerprint, nickname and `announced`; the
proposal's `established`. The CLI's `group-send`, `group-nickname`, `group-leave`, `group-delete`,
`chat --group` and `> to`. Tests: `tc-client/test/group-messages.test.ts`, `group-book.test.ts`,
`proposals.test.ts`, `tc-crypto/test/group.test.ts`, `tc-protocol/test/protocol.test.ts`,
`cli/test/group-chat.test.ts`, `cli/test/commands.test.ts`. **Played:** `npm run simulate-groups`,
scenes 23 (the check, speaking, a nickname, leaving, deleting with a message on its way) and 24 (a
creator who tells two members different lists).
