# cli

A command-line client for local development: it does what the phone app will do, without
the phone. The connection logic is in `tc-client`; `src/main.ts` is the command line.

Run everything from the repository root.

Terminal 1 — the server:

```
npm run dev:server
```

Only contacts can write to each other (`design/DECISIONS.md` D19), and people become
contacts by meeting: one shows an invitation code, the other accepts it, both in the same
room. Create the identities and give them initials once:

```
ALICE=$(npm run -s cli -- init alice)
BOB=$(npm run -s cli -- init bob)
npm run cli -- initials alice AZ       # 1 to 4 letters, A to Z; "az" is kept as AZ
npm run cli -- initials bob BB         # stored in .tc/<name>.json, next to the keys
npm run cli -- initials alice          # prints AZ
```

Then, in the same room — `TC_ROOM` — alice invites and bob accepts within 20 seconds:

```
TC_ROOM=1 npm run cli -- invite alice
invitation from AZ in room 1, valid 20 s — in the same room, run:
  npm run cli -- accept <name> tc1.hNd7t5e4….Vv9_BTAn…

TC_ROOM=1 npm run cli -- accept bob tc1.hNd7t5e4….Vv9_BTAn…
you accepted AZ's invitation, now a contact  hNd7t5e4SM8M9dIoOwlc4JYxsmOcreIVDiBNC8Rpl7U
```

and alice's terminal shows `accepted by BB, now in your contacts as BB  w678UMh8…` and
ends. Each now has the other in their contact list — in their profile file.

These are the only keys a profile will ever encrypt to or show messages from
(`design/DECISIONS.md` D20): the keys exchanged in the invitation, checked on each side,
never an id typed in. If the server is not honest and passes off another key as the one
who accepted, `invite` says so and does not add it.

- **The room** stands in for the phones being side by side; on the phone it will be
  Bluetooth. It is never sent anywhere — not to the server, not in the code. Without
  `TC_ROOM`, `invite` and `accept` fail with a message saying so.
- **From another room**, the same code fails: `TC_ROOM=2 npm run cli -- accept carol tc1.…`
  gets "that invitation cannot be used". It is not used up: bob, in room 1, can still
  accept it.
- **A code works once**, and for 20 seconds. The lifetime is the server's, since the
  server is what refuses a late code: `INVITATION_TTL_SECONDS=60 npm run dev:server`
  (1 to 300).

## The contact list

```
npm run cli -- contacts alice
alice (AZ) — 3 contacts
  BB                w678UMh8nwaeHuht3D7oo4GMLGIBoe2VQZkGVW0ToZo
  BB2               7QVWJz7jqs4sesRYEV9NHo1XHEBHZFT6uLzT4YWgEK0
  Tennis Ann  (CD)  L6wpgVAZsiG9CKztOO380SmYRs9P7YR9ptFm2LU4SJg
```

Each contact has a **label** in your list, given when you met: their initials, or — if
your list already has someone with those — the initials and the lowest free number: `BB2`,
`BB3`… Only in your list: to the other `BB`'s contacts, they may well be `BB`. A label
never changes. An **alias** is any name you choose, shown instead, with the label kept
beside it. Neither ever leaves your device (`design/DECISIONS.md` D13).

```
npm run cli -- alias alice CD "Tennis Ann"    # by label…
npm run cli -- alias alice "Tennis Ann" Ann   # …or by alias, to change it
npm run cli -- unalias alice Ann              # back to CD
```

No two contacts in one list can have the same name, ignoring case: an alias that is
already someone else's label or alias is refused.

### Removing a contact

```
npm run cli -- remove grace JPS      # by label, alias or device id
removed JPS: you are no longer contacts,
on either side, and whatever was waiting between you is deleted
```

For both of you (`design/DECISIONS.md` D21): grace disappears from jean's list too — at
once if jean is connected, otherwise the next time jean connects. `cli contacts` connects
first to catch up, so `npm run cli -- contacts jean` shows it right away. Jean is not told.
Neither can write to the other any more; to be contacts again, they meet again — and
start afresh: new label, no alias.

`cli contacts` lists what the profile file holds if the server cannot be reached, and
says so.

## Writing

Contacts write to each other by name — alias, label, or device id. Terminal 2:

```
npm run cli -- chat bob --to AZ
```

Terminal 3:

```
npm run cli -- chat alice --to BB
```

Type a line in either chat and press enter; ctrl-d quits. Incoming lines show the
sender's name in your list: `< Tennis Ann  hello`. To someone who is not in your contact book, every
line is refused before it is even encrypted: `> not sent: they are not one of your
contacts`.

**Read.** The chat acknowledges each message as it arrives — the server deletes it (D9)
— and prints it. That you have seen it is yours to say, as on a phone, where a message
is seen once it is on screen (`design/DECISIONS.md` D26): type `> seen`, and each sender
is told, in a small encrypted message of its own, that what was printed was read and the
files saved were downloaded — everything since the last `> seen`. Nothing is said
otherwise, not even when the chat closes:

```
npm run cli -- chat bob --to AZ
< AZ  see you at 8
> seen
> seen: told them 1 message read
```

With `--with-receipt`, that is said by itself — what is printed is read, what is saved
downloaded — in one receipt for what was printed together, sent before the chat closes:
`npm run cli -- chat bob --to AZ --with-receipt`. The sender's chat says which line:

```
see you at 8
> sent
> read: "see you at 8"
```

If the sender's chat was closed, the receipt waits on the server — however long, unlike a
message — and their next chat says who read what, and when it was sent. It knows because
each profile records what it sent, and to whom, in `.tc/<name>.sent.json` — ids,
receivers and times, never the text — and believes a receipt only for ids recorded as
sent to whoever sends it, once each:

```
npm run cli -- chat alice --to BB
> read by BB: your 2 messages sent on 3 Dec at 09:10
```

Only a chat shows them: `cli contacts` and the other commands leave them waiting. The
server keeps a receipt until collected, so it knows that message is to last, but cannot
read it.

Typing `> delete` on its own takes back every message you sent in this chat that the
other person has not received yet (`design/DECISIONS.md` D17). What they have received
stays. The CLI cannot tell you how many were deleted: the backend does not say, because
that would tell you whether they had received them (D14).

It takes back messages, never read receipts. If you read their message while they were
away, your receipt waits for them, and `> delete` leaves it there: having read something
cannot be taken back (D26). The server keeps to this whatever a client asks — by
`> delete`, or by naming the receipt.

## Sending a file

A file goes in a message. It is encrypted on your side with a key of its own, uploaded
once to the server, and the message carries what the receiver needs to fetch and open
it — the file's id, key and check value — encrypted like any message
(`design/DECISIONS.md` D22–D24):

```
npm run cli -- send-file alice --to BB ./holiday.jpg --text "from the trip"
sent holiday.jpg (200000 bytes) to BB:
  encrypted once, with a key of its own — 200084 bytes — and uploaded once;
  its key in a message to them, which waits if they are offline.
  It stays on the server until they have it, a day at most.
```

Bob's chat fetches it by itself — downloaded, verified, decrypted, kept:

```
npm run cli -- chat bob --to AZ
< AZ  [file: holiday.jpg, 200000 bytes]  from the trip
  saved .tc/received/bob/holiday.jpg: verified, and gone from the server for you
```

In a chat, `> file <path>` sends one to the person you are writing to.

**Who has it.** Once Bob's chat has saved the file and he types `> seen` — or at once,
with `--with-receipt` — it tells Alice so, in a receipt of its own, beside the one saying
he read the message (`design/DECISIONS.md` D26). Alice's chat
says who has it, one person at a time — by name if she sent it from that chat, by when
she sent it otherwise (`send-file`, another chat):

```
> read: [file: plan.png]
> BB has [file: plan.png]
> CD has your file sent today at 09:27
```

As for read receipts: only from her contacts, each once; Bob's `> delete` does not take
it back; and once either removes the other, nothing goes either way, and nothing is
printed.

- **Offline is fine.** The message waits, as any message does (D15), and the file with it:
  whenever Bob opens his chat, within a day, both arrive. The message is deleted from the
  server as soon as Bob has it (D9); the file as soon as Bob has kept it.
- **To several at once:** `--to BB --to CD`. The file is encrypted and uploaded once; each
  gets the key in a message of their own. It stays on the server until each of them has
  it — and whoever has it can no longer download it: after the last one, it is deleted
  at once (D24).
- **Only between contacts**, and only the receivers: the sender, or anyone else, asking
  for the file is told there is no such file — as is a receiver once either of them has
  removed the other, or once it has the file already.
- **Nothing unverified is kept.** A file changed on the way, cut short, or not the one
  the message describes is refused and nothing is written — and the server is not told
  it was received. Files are saved under the sender's name for them, as a plain name in
  `.tc/received/<you>/`: never a path, never over another file (`photo (2).jpg`).
- The server keeps only encrypted files, in `./.tc-files` (`TC_FILES`). It learns their
  size, roughly the original's, and nothing else about them.

### The same, by hand

The six steps of D23, one command each — to see what `send-file` does:

```
npm run cli -- encrypt-file ./photo.png
encrypted ./photo.png (300000 bytes) into ./photo.png.enc (300100 bytes), with a new key
  key    -BEDSJKSnsWqw1X06PXLtxIRuBDv5-p5Q6hcxcyntBg
  check  vOAOUv8UD9I33tAo2QBWgPZQ3dGidVUYfL7B_bzeocg
…
```

The key opens the file; the check value says which file it is, so nobody — not even
someone else with the key — can swap it. Neither goes to the server. Then ask for an
upload link for the **encrypted** size — exactly that many bytes will be taken:

```
npm run cli -- upload-link alice --to BB --size 300100
a file for BB, exactly 300100 bytes — upload it within 120 s:
  curl -fT ./file.enc 'http://127.0.0.1:8787/files/<id>?expires=…&size=300100&signature=…'
file id <id> — give it to them, to run on their side:
  npm run cli -- download-link <their name> <id>
```

Upload with that curl line, `./photo.png.enc` for `./file.enc`. Then send Bob the id,
the key and the check in a message — an ordinary one, encrypted like any other:

```
npm run cli -- chat alice --to BB
file <id> key <key> check <check>
```

Bob reads it in his chat, and asks for his link:

```
npm run cli -- download-link bob <id>
a file from AZ, 300100 bytes — download it within 95 s (404 until they have uploaded it):
  curl -fo ./received.enc 'http://127.0.0.1:8787/files/<id>?expires=…&signature=…'
```

He downloads with that curl line, and decrypts with the key and check from the message:

```
npm run cli -- decrypt-file --key <key> --check <check> ./received.enc
decrypted ./received.enc into ./received (300000 bytes): every piece, and the check value, verified
```

Anything changed on the way, a file cut short, another file, another key: refused, and
nothing written. It writes `<file>` without `.enc`, or `--out <path>`, and never over a
file that exists.

- `encrypt-file` and `decrypt-file` need no profile and no server: only the file, and
  the key and check.
- An upload link lasts 2 minutes (`FILE_LINK_TTL_SECONDS`, the server's); a download
  link 30 seconds: start the download at once. Ask for a new one if it runs out — a
  receiver is given 3 for one file, no more (D27). The file itself waits a day.
- By hand, nothing tells the server Bob has the file, so it stays until it expires, a
  day; `send-file` and `chat` tell it as soon as the file is kept, and it goes (D24).

## Read receipts, the awkward cases: `npm run simulate-receipts`

With the server running:

```
npm run dev:server          # terminal 1
npm run simulate-receipts   # terminal 2
```

Five people — tara, uma, victor, wendy, xavier — meet, open their chats, and write to each
other; victor's chat runs with `--with-receipt`, the others say what they saw with
`> seen`. Each chat works as `cli chat` does, and the run prints every line of every chat
as it comes, scene by scene, the awkward cases on purpose:

```
— 4. the sender is offline when her message is read
  [wendy] call me back
  [tara] < WE  call me back
  [wendy] (closes the chat)
  [tara] > seen
  [tara] > seen: told them 1 message read
  the receipt waits on the server for wendy, however long
  [wendy] > read by TA: your message sent today at 13:08
```

Read while both are online; printed but never said to be seen; `--with-receipt`; the
sender offline when it is read; the receiver offline when it is sent; the sender closing
and reopening before it is read; one `> seen` for two senders, and `> seen` again;
`> delete` after reading, and before it arrives; one file to three with `send-file` while
the sender's chat is open, each downloading in turn; a file saved but never said to be
seen; two reading each other at once; a contact removed while receipts wait for it.

Then everyone opens their chat once more, and every message is checked, in a table: shown,
exactly one read receipt; not shown, none; a file had, exactly one file receipt per
receiver; once the contact ended, nothing either way. Anything else is a `PROBLEM`, and the
run fails. The story is fixed — no seed. Like the other simulations, it replaces only its
own profiles unless given `-- --replace`.

## Files between five people: `npm run simulate-file-exchange`

With the server running:

```
npm run dev:server               # terminal 1
npm run simulate-file-exchange   # terminal 2
```

Five people — nora, oscar, priya, quinn, rosa — meet, all but quinn and rosa. Rosa goes
offline; the others send twelve files of random sizes, some to one person, some to two
or three: each encrypted once, uploaded once, its key in a message to each receiver,
who downloads, verifies, decrypts and keeps it — checked byte for byte. Rosa's files
wait for her, and arrive when she is back. Then one file shared by two is followed step
by step: gone for the one who has it, still there for the other, deleted after the
last. Then it tries what must be refused and shows each refused: more bytes than asked
for, someone else's file, one's own file, a stranger, a link edited by hand, a file
altered on the way, another file made with the same key, the wrong key, a file from a
contact just removed. It prints a `send-file` to try yourself. Like the contact list
simulation, it prints its seed (`-- --seed 7`) and replaces only its own profiles unless
given `-- --replace`.

## A network to look at: `npm run simulate-contact-list`

Inviting and accepting by hand gets slow past a few people. With the server running:

```
npm run dev:server          # terminal 1
npm run simulate-contact-list          # terminal 2
```

Twenty people — alice, adam, amelia, bob, betty, ben, charlie, chloe, david, emma, frank,
grace, jane, john, jack, jean, lucy, max, mia, olivia — get a profile and initials chosen
to collide (three `AB`, three `BB`, three `JS`, two `CD`, two `M`). They then meet at
random, about sixty times, through the real exchange: an invitation shown in a room, its
code accepted from the same room. Some codes are ignored, some are tried from another room
and refused. Then people give some contacts aliases — numbered ones more often. It prints
each meeting, a count per person, and one list as an example; after that, any list:

```
npm run cli -- contacts grace
npm run cli -- chat grace --to Coach
```

- **The same network again:** it prints its seed; `npm run simulate-contact-list -- --seed 42`.
- **Run again**, it replaces its own twenty profiles. It will not replace a profile it did
  not make — your own `alice`, say — unless told: `npm run simulate-contact-list -- --replace`.
- **The contacts are on the server too**, in memory: restart the server and it no
  longer has them. Each person keeps their list — a device does not empty a list of
  several on one answer (D21), and prints a warning instead — but nothing can be sent
  until they meet again. Run the simulation again.
- **On the DynamoDB store:** start the server with `TC_STORE=dynamodb npm run dev:server`
  and everything goes through the code the Lambdas use — with an in-memory stand-in for
  DynamoDB, not AWS.
- **To try removing:** pick two who are contacts, `npm run cli -- contacts grace`, then
  `npm run cli -- remove grace <their name in grace's list>`, and look at the other list.

## Files and settings

Identities are stored unencrypted in `./.tc/` (git-ignored). Development only.
`TC_URL` selects another server (default `ws://127.0.0.1:8787`).
