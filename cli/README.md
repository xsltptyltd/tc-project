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

## Groups, first step: `group-create` and `groups`

A group is people who have all met each other (`design/DECISIONS.md` D28). Alice has met
BB and CD:

```
npm run cli -- group-create alice --to BB --to CD
group "AZ - BB - CD" proposed, id 3vQeJm1z9yq0mX0h3F9K2w
  invitation sent to BB and CD; each waits a day at most
  The group is pending. Each of them checks, with their own contacts, that they have met everyone else
  in it — the server was not asked, and knows nothing of the group. One who has not says so
  by itself, when online, and the group cannot be created (see: cli groups, or cli chat).
```

**A group has no name to choose.** Its members see everyone's initials — or the nickname they
gave — joined by ` - `, in the order the creator listed them: `AZ - BB - CD`. Each sees their
own names: to Bob, who calls Alice "Coach", it is `Coach - BB - CD`. A group is **three people
at least**, you included — `--to` twice or more — and at most 51. Only your own contacts can
be asked. Each invitation is an ordinary encrypted
message — the server cannot tell it from a chat message, and keeps it as long as any
other, a day at most. In `cli chat`, each person sees it, and whether they can join:

```
< AZ  invites you to the group "AZ - BB - CD" — you know everyone in it
```

or, when they have not met everyone — a `?` stands for each, and that is all they know of them:

```
< AZ  invites you to the group "AZ - BB - ?" — you cannot join: you have not met 1 person in it
  AZ is told that you cannot join — and not why, or who you have not met
```

That last line is true: their device tells Alice, by itself and at once, in an encrypted
message of its own — not who they have not met. All or nothing: one who cannot join, and
the group cannot be created. Alice sees it whenever she is next online, in `cli chat` or in:

```
npm run cli -- groups alice
> group "AZ - BB - CD" cannot be created: BB has not met everyone in it
alice (AZ) — 1 group proposed
  AZ - BB - CD  cannot be created  BB has not met everyone in it  id 3vQeJm1z9yq0mX0h3F9K2w
```

**Seen.** An invitation someone saw, and said so with `> seen` in their chat — or by itself
with `--with-receipt` — is said to you the same way, as a third kind of receipt after read
and downloaded (`design/DECISIONS.md` D28): `> BB has seen the invitation to the group
"AZ - BB - CD"`, and `seen by BB` in the table. Never when it merely arrives. It settles nothing:
seen is not joined.

### Joining and declining

An invitation is **kept** on your profile until you answer it or it is a day old — the server
forgot it when your chat acknowledged it — in `.tc/<name>.invitations.json`. List them, and answer:

```
npm run cli -- invitations bob
bob (BB) — 1 group invitation
  AZ - BB - CD  to answer  from AZ: npm run cli -- join bob 4meBrwce   or   decline  id 4meBrwceEr8uH5B2mBEDuQ

npm run cli -- join bob 4meBrw          # any unique start of the id, 4 letters at least
you joined the group "AZ - BB - CD"
npm run cli -- decline carol 4meBrw     # a choice: alice is told it as one, and the group cannot be created
```

You can only join a group whose members you have all met — as your contacts are *now* — and answer
once. Alice sees each answer, and when the last one has joined, **the group is created**:

```
npm run cli -- groups alice
> BB has joined the group "AZ - BB - CD"
> CD has joined the group "AZ - BB - CD"
> group "AZ - BB - CD" is created: everyone joined
alice (AZ) — 1 group proposed
  AZ - BB - CD  created  everyone joined: BB and CD  id 4meBrwceEr8uH5B2mBEDuQ
alice is in 1 group
  AZ - BB - CD  id 4meBrwceEr8uH5B2mBEDuQ
```

Alice then tells each of them — whenever they are next online, in `cli chat`, `invitations` or
`groups` — `> group "AZ - BB - CD" is created: everyone joined — you are in it`, and the group is in
their `cli groups` too (`.tc/<name>.members.json`, for good). If the group **cannot** be created —
someone declined, could not join, could not be asked, or stopped being a contact — those who had
joined, and those who had not answered, are told instead: `> group "…" cannot be created: AZ says
so`.

Until then a group is **pending** (`asked BB and CD; seen by BB; joined: nobody yet`); after a
day with neither, **expired**. The proposals are kept in `.tc/<name>.groups.json` — ids and device
ids — and an answer is believed only for a group you proposed, from someone you invited to it,
once (`design/DECISIONS.md` D28).

### Removing a contact you share a group with

**The one who removes leaves the group — unless they made it, and then the other is taken out**
(`design/DECISIONS.md` D21, D28):

```
npm run cli -- remove bob CD        # bob did not make "AZ - BB - CD"
removed CD: you are no longer contacts, …
you left the group "AZ - BB - CD": you removed someone in it, and did not make it

npm run cli -- remove alice CD      # alice made it
CD is out of the group "AZ - BB - CD": you made it, so you stay
```

The others in the group are told, the next time they are online: `> BB left the group "AZ - CD"`, or
`> CD was taken out of the group "AZ - BB" by AZ`. The one taken out is not told, as with any contact
that is removed (D21): the group is simply gone from their `cli groups`. A group with one other
person left is gone; with two, it is still a group.

## Groups, once they exist: speaking, a nickname, leaving, deleting

(`design/DECISIONS.md` D29.) Alice, Bob and Carol have made `AZ - BB - CD` and all joined. The
moment it is created each member tells the others which list it accepted, and they compare —
once. You see it as the others say so:

```
npm run cli -- groups alice
> BB holds the same group "AZ - BB - CD" as you
> CD holds the same group "AZ - BB - CD" as you
```

A creator who gave two members different lists is found out by them: `> CD holds another list for
the group "AZ - BB - CD" than you do: the one who made it told you different things. You are out of
it` — on both their sides.

**Saying something in it**: one message to each member, encrypted for each, and each says it was
said in the group. A group is found by its nickname, its members' names, or four characters of its id:

```
npm run cli -- group-send alice AZ-BB dinner at 8?        # by name, or by id: group-send alice 3vQe …
> sent to BB and CD in "AZ - BB - CD"

npm run cli -- chat alice --group "AZ - BB - CD"          # a chat with a group chosen
> to BB                                                   # the terminal's dropdown: now only BB
> to AZ - BB - CD                                         # and back to the group
```

Bob's chat prints `< AZ [AZ - BB - CD]  dinner at 8?`. **Everything that comes in is printed, from
anyone**; the group is only said. A message still waiting when the group was deleted arrives all the
same, as `< AZ [a group you are not in]  …`: it was encrypted for you, and you can read it.

**A file, for the whole group — encrypted once, with one key for all**: the file is encrypted once, as it
is read, and uploaded once; the key goes to each member in a message of its own, encrypted for each. Nothing is
encrypted for each member but that message (`design/DECISIONS.md` D23, D24, D29).

```
npm run cli -- group-send-file alice Climbing ./plan.txt --text "for saturday"
sent plan.txt (14700 bytes) to BB and CD in "Climbing":
  encrypted once, with one key for all of them — 14736 bytes — and uploaded once;
  the key is in a message to each, encrypted for each, which waits if they are offline.
  It stays on the server until each has it, a day at most.
```

Or `> file ./plan.txt` in `chat alice --group Climbing`. Each member's chat saves it in `.tc/received/<name>/`
and prints `< AZ [Climbing]  [file: plan.txt, 14700 bytes]  for saturday`; once they type `> seen` you see
`> BB has [file: plan.txt]`, member by member. One who is offline has it waiting, for a day; the file is
deleted from the server after the last. A member the server does not have as your contact is left out — and
said so — instead of stopping the others.

**A nickname, on your device only** — nobody else, and not the server, is ever told, and it needs no
connection (stop the server and try):

```
npm run cli -- group-nickname bob 3vQe Climbing
"AZ - BB - CD" is called "Climbing" here — on this device only; nobody else is told
# Bob's chat now prints [Climbing]; Alice and Carol still see [AZ - BB - CD]
npm run cli -- group-nickname bob Climbing                # no nickname: takes it away
```

**Leaving, deleting**: anyone can leave, and the others are told (`> BB left the group "AZ - CD"`);
only the one who made a group can delete it for everyone (`> the group "…" was deleted by AZ: you are
out of it`). Nobody is added to a group: delete it and make it again, and every member checks it afresh.

```
npm run cli -- group-leave bob 3vQe
npm run cli -- group-delete alice 3vQe
```

`npm run simulate-groups` plays this: scene 25 (a file shared with a group), scene 23 (the check, speaking, a nickname, leaving, a delete
with a message on its way) and scene 24 (a creator who tells two members different lists).

### By hand: four people, two terminals each

The whole of it, from nothing. The server in one terminal (`npm run dev:server`), then, from
the repository root:

```
# once: four people, with initials
for n in alice:AZ bob:BB carol:CD erin:EF; do npm run -s cli -- init ${n%%:*}; npm run -s cli -- initials ${n%%:*} ${n##*:}; done

# everyone meets alice, and bob meets carol — not erin and carol. In two terminals, each time,
# inside the 20 seconds the code lasts (the code is printed by the first, and passed to the second):
TC_ROOM=1 npm run cli -- invite alice                       # prints: accept <name> tc1.…
TC_ROOM=1 npm run cli -- accept bob tc1.…                   # …and so for carol, erin; then
TC_ROOM=1 npm run cli -- invite bob                         # bob and carol
TC_ROOM=1 npm run cli -- accept carol tc1.…

npm run cli -- contacts alice                               # BB, CD, EF

# a group that works: alice, bob, carol — bob and carol have met
npm run cli -- group-create alice --to BB --to CD           # group "AZ - BB - CD" proposed
npm run cli -- chat bob --to AZ                             # < AZ  invites you to the group "AZ - BB - CD" …
> seen                                                      #   type it: alice is told
npm run cli -- groups alice                                 # pending; seen by BB
npm run cli -- join bob <the start of the id>               # and the same for carol, from her own profile
npm run cli -- groups alice                                 # > group "AZ - BB - CD" is created: everyone joined
npm run cli -- groups bob                                   # bob is in 1 group: AZ - BB - CD

# a group that cannot be: erin has not met carol
npm run cli -- group-create alice --to EF --to CD
npm run cli -- chat erin --to AZ                            # … you cannot join: you have not met 1 person in it
npm run cli -- groups alice                                 # > group "AZ - EF - CD" cannot be created: EF has not met everyone in it

# what is refused, before anything is sent
npm run cli -- group-create alice --to BB                   # a group is at least 3 people
```

Everything is in `.tc/`: `alice.json` (keys, initials, contacts), `alice.sent.json` (what she
sent, and to whom), `alice.groups.json` (the groups she proposed, who was invited, who said
what), `alice.invitations.json` (those she was invited to, until answered) and `alice.members.json`
(the groups she is in). Look at them, or delete one to start over (`rm .tc/alice*`).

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

## Groups between ten people: `npm run simulate-groups`

The groups feature as a world to look at, and to check. With the server running:

```
npm run dev:server          # terminal 1
npm run simulate-groups     # terminal 2
```

Ten people — alice, bob, beth (also `BB`), carol, dave, erin, frank, gina, hugo, ivan — meet in
the library through the real invitation exchange: alice, bob, beth, carol and dave all know
each other; erin knows alice and bob, frank only alice, gina alice and carol, hugo bob and
carol and not alice; ivan nobody. Each opens a chat as `cli chat` does; each proposal is a
`cli group-create`, each look at the groups a `cli groups`, each `> seen` typed. Then, scene
by scene, each step printed and each outcome checked (`✓`, or `PROBLEM`):

1. people who all know each other · 2. `> seen`, and only seen · 3. **the happy path, to the end**:
everyone can join, sees it, joins — and the group is created, for each of the four, the same four
devices; the final table marks it ◄ · 4. one declines: cancelled for the one who joined and the one
who had not answered · 5. two who have not met · 6. only the people concerned speak, and the one
who could join is told it cannot be · 7. what a group cannot be (fewer than three, a repeat,
yourself, someone not your contact — by the CLI, and by a client that skips it) · 8. nicknames, and
two with the same initials · 9. an invitee offline, who joins when back: created for both · 10. the
creator away when the answers come · 11. the creator away when the last one joins: created when she
is back · 12. an invitee closing the moment the invitation is printed · 13. the app closed before
answering: the device kept the invitation · 14. read and seen as two receipts · 15. the server
having lost a contact: the group cannot be made, and the others are told at once · 16. the devices
deciding, not the server · 17. answers and results nobody should believe — from someone not invited,
for a group never proposed, naming someone else's invitation, asked to last, repeated, changed, a
"created" from someone who is not the creator, for a group not joined, with another list — and a lie
nothing can check · 18. an invitation that does not list you, and one asked to last · 19. what a
person cannot answer: what is over, what they could not join, what they do not have, what is a day
old · 20. a proposal from yesterday · 21. a contact removed mid-proposal · 22. a contact removed in a
group that exists: the one who removes leaves, unless they made it — the others are told, the one
taken out is not · 23. invitations left waiting for you.

It ends with every group alice proposed, with what it should be, what it is, and what each
invitee's own device said (could it join?); any difference is a `PROBLEM` and the run fails.
It says how many groups were created, and checks that each one is in the books of everyone in it.
The story is fixed, with no seed. It replaces only
its own profiles unless given `-- --replace`.

**What it leaves.** The ten profiles in `.tc/`, with contacts, what was sent and the groups
proposed, the invitations they hold and the groups they are in, and — on the server, until it
restarts or a day passes — two proposals nobody has opened. Open them as any of the ten, and finish
them:

```
npm run cli -- groups alice                 # a score of groups, in every state
npm run cli -- invitations bob              # a group he can join: to answer
npm run cli -- join bob <id>                # …and beth, and carol: on the third, it is created
npm run cli -- groups alice                 # > group "AZ - BB - BB2 - CD" is created: everyone joined
npm run cli -- chat erin --to AZ            # the other: erin has not met carol — her device tells alice
```

**Findings it shows**, on purpose, and which are still open (`design/DECISIONS.md` D28): on
bob's and beth's screens two members of one group are both `BB`; a person can lie in their
answer, and nothing can check it — it ends the group for those who joined; a group of two devices
the server does not know are contacts is created all the same, and their messages to each other
would be refused. **To add a feature**, add its scenes to the end of `SCENES`
in `cli/src/simulate-groups.ts`, and what it should leave to the final table.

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
