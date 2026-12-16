# tc-protocol

The agreement between a device and the backend: what each may say to the other, and in
what shape. Both sides import this package, so they cannot disagree.

It contains descriptions and checks only. It does not encrypt, store or send anything.

## The conversation today

**1. Connecting.** A device opens a connection and proves who it is. The proof is three
parts joined by dots: its id, the current time, and a signature of the two made with its
secret key. The backend accepts it if the signature is right and the time is within 60
seconds of its own clock.

**2. What a device can say.**

| Frame | Meaning | State |
|---|---|---|
| `send` | "deliver this encrypted text to that device" — only to a contact; `lasting`: keep it until collected (read receipts) | works |
| `ack` | "I have message X, delete it" — sent by the client as soon as it has it | works; no answer |
| `fetch` | "send me what is waiting for me" — sent right after connecting | works |
| `unsend` | "take back what I sent to Y that they have not received" — one message, or all; never a read receipt | works; no answer |
| `invite` | "hold this invitation for a few seconds" — a token id and my initials | works |
| `accept` | "I accept X's invitation" — token id, X, my initials, a MAC; makes us contacts | works |
| `remove` | "X and I are no longer contacts" — for both, waiting messages deleted | works |
| `contacts` | "who are my contacts?" — used only to drop contacts removed meanwhile | works |
| `upload_link` | "I want to send Y (and Z…) a file of N bytes" — only to contacts, one upload for all | works |
| `download_link` | "give me a link to file F" — only those it was sent to, until they have it | works |
| `file_ack` | "I have file F: I will not download it again" — gone for all after the last | works |

**3. What the backend can say.**

| Event | Meaning |
|---|---|
| `message` | "here is a message for you" (carries an envelope) — pushed live, or in answer to `fetch` |
| `sent` | "your message was accepted" — and nothing more |
| `invited` | "your invitation is held for N seconds" |
| `accepted` | "that invitation was yours; you are contacts now; here are the inviter's initials" |
| `invitee` | to the inviter: "someone accepted your invitation, and is a contact now" — their id, initials, MAC |
| `removed` | "you and X are not contacts" — the answer to `remove`, the same either way |
| `contact_removed` | to both sides' devices: "X is no longer your contact" — drop it, quietly |
| `contacts` | the answer to `contacts`: your contacts' device ids |
| `upload_link` | "PUT the encrypted file, at most N bytes, to this link" — with the file id to pass on |
| `download_link` | "GET file F, sent by X, at this link" — for 30 seconds; 3 links for one file at most |
| `file_acked` | "you will get no link for file F again" — the same whatever there was |
| `error` | "that frame was refused", with a short reason |

The backend never tells a sender whether the other person is connected, has received
the message or has read it (`design/DECISIONS.md` D14). Only the receiver of a message
can delete it, and the backend's answer to `ack` is always the same: nothing (D9). That a
message was read comes from the reader's own device, inside an encrypted message (5.,
D26), which the backend keeps until it is collected — the one message without 24 hours.

**4. The envelope** is what the backend stores and forwards: a message id, who it is from,
who it is to, the encrypted text, when it was sent and when it expires (24 hours later).
The backend can read all of it except the encrypted text. After it expires the message is
never delivered, even if it is still stored. A message sent `lasting` has no expiry: it
waits until its receiver acknowledges it. Only read receipts are sent so, and a client
shows no message that came in one.

**5. Inside the encrypted text** is the payload: a version number and the text — or, for
a read receipt, the type `read` and the ids of the messages seen, up to 100
(`ReadPayloadSchema`, `design/DECISIONS.md` D26). The sender believes a receipt only for
ids it recorded sending to whoever sent the receipt, each once. A message written without
a type is a message, as before.

**6. Contacts.** A message to anyone who is not a contact is refused: `not_a_contact`
(`design/DECISIONS.md` D19). Initials are 1 to 4 letters, A to Z, upper case. An
invitation is known to the backend only by its token id, a hash of a key made from the
code's secret and a proximity value, neither of which the backend ever sees; the key, the
MAC and why are in D18. Whatever the reason an invitation is refused — including a code
accepted from the wrong place — the answer is the same: `invitation_invalid`.

**7. Files.** Never through the websocket: the frames only ask for signed links, and the
file goes over plain HTTP (`design/DECISIONS.md` D22). A file is named by a random id the
backend chooses, is 1 byte to 5 GiB, and goes to one receiver or up to 50 with one
upload. It lasts as long as a message may wait, 24 hours — less once every receiver has
said it has it (`file_ack`, D24); an upload link lasts 2 minutes (`FILE_LINK_TTL_SECONDS`), a download link 30 seconds
(`FILE_DOWNLOAD_LINK_TTL_SECONDS`), and a receiver is given 3 of them for one file
(`FILE_DOWNLOAD_LINKS_MAX`, D27).
Only a receiver that does not have it yet can have a download link, while the sender is
still its contact; otherwise `file_invalid`, whatever the reason. A backend with nowhere
to keep files answers `files_unavailable`.

**8. A file in a message.** The payload can carry a file (`FileAttachmentSchema`): its
id, its key, its check value, its size, and a name and a type if the sender gives them —
all of it inside the encryption, where the backend never sees it (D23, D24). A client
that does not know about files shows the text and ignores the file. Once the file is
downloaded, the receiver says so in a receipt of its own (`DownloadedPayloadSchema`,
`type: 'downloaded'`), naming the message that carried the file to it — never the file's
id or key, which everyone the file was sent to shares (D26).

**9. A group invitation** is a payload too (`GroupInvitePayloadSchema`, `type:
'group_invite'`): a group id the creator chose and everyone in the group — the
creator and the invitee included — **by tag**, a hash of the group and the device id, never
the device id itself (D28). There is no name: each device names the group of its members'
names, joined by " - ". A group is 3 people at least, the creator included, and 51 at most. It goes in an ordinary `send`: there is no group frame, and the
backend cannot tell it from a message. It waits and expires like one, and is never `lasting`.
Whether the invitee can join is decided on its own device, from its own contacts. An
invitee that has not met everyone else says so by itself, in a payload of its own
(`GroupAnswerPayloadSchema`, `type: 'group_answer'`), sent back to the creator like any
message: `cannot_join` — it names nobody — or, said by the person, `join` or `decline`. The
creator believes an answer only for a group it proposed, from someone it invited to it, the
first from each. When everyone has joined the group is created; one who cannot, or declines,
and it cannot be. The creator says how it ended to each invitee (`GroupResultPayloadSchema`,
`type: 'group_result'`): `created`, with the list of tags the group was made of, which a member
compares with the invitation it joined; or `cancelled`, to everyone who does not know already.
When a member removes a contact they share a group with (D21), **the one who removes leaves — unless
they made the group, and then the other is taken out**: the device that did it tells each other
member (`GroupExitPayloadSchema`, `type: 'group_exit'`): no `member` — *I leave*; or `member`, a tag —
*I took that one out*, believed only from the creator. That the person has seen an invitation is
said in a third kind of receipt (`GroupSeenPayloadSchema`, `type: 'group_seen'`), naming the
messages that carried the invitations, believed like a read receipt (D26) — but not
`lasting`, since an invitation lives a day.

**10. After a group exists (D29).** A message may carry `group`, the group's ref — a hash of its
creator and id — as a context: *said within that group*. It is never checked again, and a message
still waiting when the group is deleted is delivered. Once, when a group is created, each member tells
each other its **fingerprint** of the list it accepted (`GroupConfirmPayloadSchema`, `type:
'group_confirm'`; `reply` for the answer to a confirmation from someone not in the list, never
answered in turn), so that a creator who gave two members different lists is found out. `group_exit`
with `deleted: true` — only from the creator — deletes the group for everyone. The backend sees
none of it: all of it is inside the ciphertext of ordinary `send`s.
