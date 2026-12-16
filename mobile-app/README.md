# mobile-app

The React Native (Expo) app. Built and tested on Android; iOS is kept possible but
unproven (`design/DECISIONS.md` D12).

What exists is basic: enough to add someone, see who you have, write to them, and send
them a file. It also runs as a web page, to work on it without a phone (below).

- **Settings:** your initials (1 to 4 letters, all anyone sees of your name) and the
  server address. Asked on first launch.
- **The thread:** the first screen. Everything said, with anyone, in one list, kept in
  memory only. Each message says who it is from (`BB`) or to (`to BB`).
- **Who a message goes to:** shown beside what you type ("To: BB"), chosen in a drawer of
  your contacts, or by pressing a message you received. Nobody is chosen at start, and
  nothing can be sent until someone is. The app never changes the choice: not when
  someone else writes, not when you have a single contact.
- **People:** the people this phone met in person, by alias or label (`BB2`). Only they
  can be written to, and only their messages are shown (`design/DECISIONS.md` D19, D20).
  Pressing one: write to them, rename (an alias, on this phone only), take back what
  they have not received yet, remove.
- **Add someone:** one person shows a code, the other enters it. Both must be in the
  same room (below).
- **Files:** "File" in the thread chooses one and sends it — encrypted on the phone, 25 MB at
  most. One received is downloaded, verified and kept until the app closes: up to 5 MB
  by itself, larger when you press "Get it". Pictures are shown; "Open" hands any file
  to the phone, to view it or save it elsewhere (`design/DECISIONS.md` D24).
- **Read receipts:** under your messages: sent, then read once they have seen it. Theirs
  count as read only once on screen — the thread open, the app in front — not when the
  phone receives them (`design/DECISIONS.md` D26). Read while you were away, or before
  you last opened the app: a line in the thread says whose messages, by when they were
  sent. A message read on this phone after it reconnected, or while offline, is not
  reported. A file has a receipt of its own: under one you sent, "they have the file"
  once their device downloaded, verified and kept it — which is not the same as read.

- **Groups** (`design/DECISIONS.md` D28, D29): "Groups" in the thread. A group is people who have all
  met each other — a circle, a way to write to several at once, never a conversation: it has no
  messages of its own. *New group*: choose at least two of your people; each is asked, and checks on
  their own phone that they know everyone in it; it exists when everyone has joined. Invitations
  show on the same screen (Join / Decline; a phone that has not met everyone cannot join, and says
  so to the creator by itself). A group is a destination beside the people in the drawer, and says
  whom it will reach (*Reaches: BB, CD*); a message to it is one message to each, with a receipt
  of its own (*sent to BB, CD · read by BB*), and shows in the others' thread as *AZ · in AZ - BB - CD*.
  A **picture** or any file is shared the same way: encrypted once, with one key for all, uploaded once; the
  key goes to each person in a message of its own, and a picture is shown in everyone's chat (*AZ · in the group*).
  A member the server has lost as a contact does not stop the others: the sender is told who did not get it.
  A group has a **nickname on this phone only** — set with no connection, never sent. It is left
  from its screen; its creator alone can delete it, for everyone. Someone leaving, or being taken
  out, is not announced: the list of who a message reaches just follows. Removing a contact asks
  first which groups you would leave.

Not built: the QR code and camera — the code is text, copied and pasted — and
Bluetooth. **A room stands in for being side by side:** a field on the "Add someone"
screen, `1` by default, so everyone is in the same room unless it is changed. It is the
terminal's `TC_ROOM`: a phone in room `1` and `TC_ROOM=1 npm run cli -- invite alice` can
add each other. The room is never sent to the server. Bluetooth will replace it behind
the same interface (`Proximity` in `tc-client`), without changing the screens.

```
App.tsx                 state, connection, and which screen is shown
src/ThreadScreen.tsx    the one thread, and who the next message goes to
src/ContactsScreen.tsx  the list of people
src/ContactScreen.tsx   one person: write to, rename, take back, remove
src/GroupsScreen.tsx    invitations to answer, the groups you are in, the ones you proposed
src/NewGroupScreen.tsx  choose who to ask
src/GroupScreen.tsx     one group: who it reaches, a nickname, write to, leave, delete
src/MeetScreen.tsx      show a code / use a code
src/SettingsScreen.tsx  initials, server
src/room.ts             the room, as a Proximity
src/contact-book.ts     the contact book in secure storage — laid out there by tc-client's
                        storedContactBook, tested in tc-client (no phone, no Expo needed);
                        and what this phone sent, and to whom, for read receipts (D26)
src/identity.ts         create / load the identity (secure storage)
src/settings.ts         remembered server address, initials and room
src/platform/           what differs between a phone and a browser, each in two files:
  storage.ts / .web.ts  where the identity, contacts and settings are kept
  files.ts / .web.ts    choosing a file, keeping one received, opening it
  confirm.ts / .web.ts  asking before removing someone
```

The steps of sending and receiving a file are not here but in `tc-client`
(`sendFileBytes`, `receiveFileBytes`), tested there without a phone.

The encryption and connection code are the shared `tc-crypto` and `tc-client` packages.

## Run it on Android

You need the Android SDK with an emulator, or a phone with USB debugging. The app runs
inside Expo Go, which is installed on the device automatically the first time.

The app has its own install, separate from the rest of the repository. From the
repository root, once:

```
npm install                        # the shared code
npm --prefix mobile-app install    # the app
```

Then, in two terminals:

```
npm run dev:server                 # the backend, on this computer
npm run app -- --android           # builds the app and opens it on the emulator/phone
```

- **Emulator:** the default server address `ws://10.0.2.2:8787` is this computer as seen
  from the emulator. Nothing to change.
- **Real phone:** start the server with `HOST=0.0.0.0 npm run dev:server`, and in the app
  set the server to `ws://<this computer's address on the wifi>:8787`.

To talk to it, use the command-line client (`cli/README.md`). In the app: set your
initials, press Connect, then "Add someone". Either side can show the code.

```
npm run cli -- init alice
npm run cli -- initials alice AZ

# the terminal shows a code; paste it in the app under "Use their code", room 1
TC_ROOM=1 npm run cli -- invite alice

# or the app shows a code ("Show a code"); use it from the terminal
TC_ROOM=1 npm run cli -- accept alice <code>

npm run cli -- chat alice --to <your initials, as alice's list shows them>
```

Text copied on the computer can be pasted in the emulator, and the other way round.
`INVITATION_TTL_SECONDS=120 npm run dev:server` leaves two minutes to copy a code
instead of twenty seconds.

To try files: `npm run cli -- send-file alice --to <your initials> ./photo.png` sends
one to the app, and "File" in the app sends one to `cli chat`, which saves it in
`.tc/received/alice/`.

File links point at `127.0.0.1` by default, which a phone or an emulator does not reach:

- **Emulator:** forward the port and use this computer's own address in the app —
  `adb reverse tcp:8787 tcp:8787`, then set the server to `ws://127.0.0.1:8787`. Or keep
  `ws://10.0.2.2:8787` and start the server with `TC_FILES_URL=http://10.0.2.2:8787`
  (then the CLI on this computer cannot use those links).
- **Real phone:** `HOST=0.0.0.0 TC_FILES_URL=http://<this computer's address>:8787 npm run dev:server`.

## Run it in a browser

No phone, no emulator, no Android SDK: the same screens as a web page.

```
npm run dev:server
npm run app -- --web               # opens http://localhost:8081
```

Everything works the same — adding someone, chatting, sending and receiving files — with
the command-line client or a second browser window on the other side. Each browser
profile is one device: to be two people in browsers, use two profiles, or a private
window for the second.

What differs is in `src/platform/`, and only there:

- **Storage is not protected.** A browser has no secure storage, so the identity (secret
  key included) and the contacts are in the page's storage. For development only; the
  Settings screen says so.
- **Files** are chosen with the browser's file dialog, kept in the page's memory, and
  "Open" downloads them.
- **Removing** asks with the browser's own dialog.

What a browser cannot show: anything of the phone itself — secure storage, the Android
file picker and share sheet, and later the camera and Bluetooth. Those still need a
phone or an emulator. Tried on Android (emulator, Expo Go) and in Chrome; not on iOS.

`ios/` and `android/` folders are not in the repository; nothing here needs them yet.

## Tests in a browser

```
npm install --prefix mobile-app    # once: the app has its own install
npm run test:e2e                   # from the repository root
```

`e2e/app.e2e.test.ts` plays the app as people use it: two or three copies of the web
page, each a person with an identity of their own, in a headless Chrome, against a local
backend started for each test. What is checked is what each of them sees: the first
start, adding someone (and a wrong room, a used code, something that is not a code), the
thread and who a message goes to, read receipts (on screen or not, while away, after the
app was closed), names, take back, removing, and files — a picture each way, what the
backend holds meanwhile, and one altered there.

- **Not part of `npm test`,** which runs on Node alone. These need the app's install and
  a Chrome or Chromium; `CHROME_PATH` says where, if it is not found.
- **No package added.** Chrome is driven over its DevTools protocol with what Node has
  (`e2e/browser.ts`); `e2e/world.ts` starts the backend and the people.
- **When one fails,** what each person's screen showed is saved in `e2e/failures/`.
- **Only the web page is tested this way.** What differs on a phone — `src/platform/`:
  secure storage, the file picker, "Open" — is not.

## Tests: the web page, in a browser

The app runs as a web page, so it is tested as one: `npm run test:e2e` (from the repository root)
builds it (`expo export --platform web`), serves it, and drives a headless Chrome over its DevTools
protocol — no browser-automation package. Each person in a test is a copy of the page in a browser
context of its own (a separate identity), talking through a local backend started for that test; what
is asserted is what each sees on screen. It needs the app's own install (`npm --prefix mobile-app
install`) and a Chrome or Chromium (`CHROME_PATH` if it is somewhere unusual). The native Android app
is not tested this way.

**Only the group media tests** — a picture shared with a group, shown in everyone's chat:

```
npm run test:e2e:group-media             headless
npm run test:e2e:headed:group-media      in windows you can watch
npm run test:e2e:headed -- mobile-app/e2e/group_media.e2e.test.ts -t "shown properly"   one of them
```

Any file, or a test by name (`-t`), can be given after `--` to `test:e2e` and `test:e2e:headed`.

**To watch the tests run**, with real Chrome windows on your screen — one per person, side by side,
each with a badge (AZ, BB, …), and what is about to be pressed outlined in orange:

```
npm run test:e2e:headed                                   # all of them
TC_E2E_HEADED=1 npx vitest run --config vitest.e2e.config.mts mobile-app/e2e/groups.e2e.test.ts -t "nickname"
```

Each action is followed by a pause (`TC_E2E_SLOW`, milliseconds, 500 by default) and each test ends
with a hold so the last screen can be read (`TC_E2E_HOLD`, 2000). `TC_E2E_WINDOW_WIDTH` and
`TC_E2E_WINDOW_HEIGHT` size the windows (600 × 1000). It needs a screen (`DISPLAY`); the tests
themselves are the same, only slower. A first empty `about:blank` window stays open: it is Chrome's own.

```
e2e/app.e2e.test.ts     the thread, contacts, files
e2e/groups.e2e.test.ts  making a group, writing to it, nicknames, leaving, deleting, removing a contact
                        in a group, and a creator who gives two members different lists (forged
                        with the creator's own key, read from its page)
e2e/group_media.e2e.test.ts
                        a picture shared with a group: shown decoded and whole in everyone's chat, one upload
                        and one key for all, kept for a member who is away, not sent to one who left, and a
                        member the server has lost does not stop the others
e2e/world.ts            a backend of its own and as many people as a test asks for
e2e/browser.ts          the Chrome driver; a failed test saves each person's screen to e2e/failures/
```
