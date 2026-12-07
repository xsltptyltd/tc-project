// The app as people use it, in a browser: two or three copies of the web page, each a
// person with an identity of their own, talking through a local backend started for the
// test. What is checked is what each of them sees on screen.
import { openSync, closeSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { World } from './world';

const ASSETS = join(import.meta.dirname, '..', 'assets');
const PICTURE = join(ASSETS, 'icon.png');
const SMALL_PICTURE = join(ASSETS, 'favicon.png');

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let world: World;

beforeEach(async () => {
  world = await World.start();
});

afterEach(async (context) => {
  if (context.task.result?.state === 'fail') await world.screenshots(context.task.name);
  await world.end();
});

describe('starting', () => {
  it('asks for initials first, and says a browser keeps the identity unprotected', async () => {
    const page = await world.browserPage();
    await page.waitFor('initials');
    expect(await page.textOf('title')).toBe('Settings');
    await page.waitFor('insecure');
  });

  it('lets nothing be written until connected, and until someone is chosen', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);

    // Connected, a contact, but nobody chosen: the app does not choose for the person.
    expect(await alice.page.textOf('target')).toContain('To: choose');
    expect(await alice.page.enabled('draft')).toBe(false);
    expect(await alice.page.enabled('send-file')).toBe(false);

    await alice.writeTo('BB');
    expect(await alice.page.enabled('draft')).toBe(true);

    await alice.disconnect();
    expect(await alice.page.enabled('draft')).toBe(false);
  });

  it('keeps initials and contacts when the app is closed, and no message', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await alice.writeTo('BB');
    await alice.say('this will not be kept');
    await bob.page.waitText('this will not be kept');

    await bob.page.reload();
    await bob.page.waitFor('connect');
    expect(await bob.page.textOf('title')).toBe('tap-chat'); // not asked for initials again
    await bob.page.waitText('you are BB');
    await bob.page.waitText('Nothing said');
    await bob.page.click('people');
    await bob.page.waitFor('contact-AZ');
  });
});

describe('adding someone', () => {
  it('needs the same room', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await alice.page.click('people');
    await alice.page.click('add-someone');
    await alice.page.click('show-code');
    const code = (await alice.page.textOf('my-code')).trim();

    await bob.page.click('people');
    await bob.page.click('add-someone');
    await bob.page.fill('room', '2');
    await bob.page.fill('their-code', code);
    await bob.page.click('accept-code');
    await bob.page.waitTextOf('problem', 'That code cannot be used');
    await bob.toThread();
    await bob.page.click('people');
    await bob.page.waitText('Nobody yet');
  });

  it('refuses what is not a code', async () => {
    const bob = await world.person('BB');
    await bob.page.click('people');
    await bob.page.click('add-someone');
    await bob.page.fill('their-code', 'hello, add me');
    await bob.page.click('accept-code');
    await bob.page.waitTextOf('problem', 'That is not a code');
  });

  it('makes two contacts with one code, and the code works once', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    const carol = await world.person('CD');
    await alice.page.click('people');
    await alice.page.click('add-someone');
    await alice.page.click('show-code');
    const code = (await alice.page.textOf('my-code')).trim();

    await bob.page.click('people');
    await bob.page.click('add-someone');
    await bob.page.fill('their-code', code);
    await bob.page.click('accept-code');
    await bob.page.waitTextOf('notice', 'Added AZ');
    await alice.page.waitTextOf('notice', 'Added BB');

    await carol.page.click('people');
    await carol.page.click('add-someone');
    await carol.page.fill('their-code', code);
    await carol.page.click('accept-code');
    await carol.page.waitTextOf('problem', 'That code cannot be used');
  });
});

describe('the thread', () => {
  it('shows a message with who it is from, and tells the sender when it was read', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);

    await alice.writeTo('BB');
    await alice.say('see you at 8');
    await bob.page.waitText('see you at 8');
    expect(await bob.page.textOf('from')).toBe('AZ');
    expect(await alice.page.textOf('to')).toBe('to BB');
    // Bob has it on screen: Alice's line goes from "sent" to "read".
    await alice.page.waitText('read');
    expect(await alice.page.text()).not.toContain('\nsent');
  });

  it('does not say read while the message is not on screen', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await bob.page.click('people'); // Bob is looking at something else

    await alice.writeTo('BB');
    await alice.say('are you there?');
    await alice.page.waitText('sent');
    await pause(1500);
    expect(await alice.page.text()).not.toContain('read');

    await bob.toThread();
    await bob.page.waitText('are you there?');
    await alice.page.waitText('read');
  });

  it('delivers what was sent to someone away, when they connect', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await bob.disconnect();

    await alice.writeTo('BB');
    await alice.say('for when you are back');
    await alice.page.waitText('sent');

    await bob.connect();
    await bob.page.waitText('for when you are back');
    await alice.page.waitText('read');
  });

  it('tells a sender who closed the app that their message was read, by when it was sent', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await bob.page.click('people'); // received, not read

    await alice.writeTo('BB');
    await alice.say('read me later');
    await alice.page.waitText('sent');
    await pause(1100); // the app must open in a later second than the message was sent
    await alice.restart();
    await alice.page.waitText('Nothing said'); // the message itself is gone from her screen

    await bob.toThread();
    await alice.page.waitTextOf('info', 'BB read your message sent today at');
  });

  it('never changes who the person is writing to', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    const carol = await world.person('CD');
    await world.meet(alice, bob);
    await world.meet(alice, carol);

    await alice.writeTo('BB');
    await carol.writeTo('AZ');
    await carol.say('carol here');
    await alice.page.waitText('carol here');
    // Carol wrote; Alice is still writing to Bob.
    expect(await alice.page.textOf('target')).toContain('To: BB');
    await alice.say('this is for bob');
    await bob.page.waitText('this is for bob');
    await pause(500);
    expect(await carol.page.text()).not.toContain('this is for bob');

    // Pressing what Carol said chooses her: the person's own act.
    await alice.page.evaluate(
      `[...document.querySelectorAll('[data-testid="reply"]')].find((e) => e.innerText.includes('carol here')).click()`,
    );
    await alice.page.waitTextOf('target', 'To: CD');
    await alice.say('and this for carol');
    await carol.page.waitText('and this for carol');
    await pause(500);
    expect(await bob.page.text()).not.toContain('and this for carol');
  });
});

describe('a contact', () => {
  it('can be given a name, on this device only', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);

    await alice.openContact('BB');
    await alice.page.fill('alias', 'Ben');
    await alice.page.click('save-alias');
    await alice.page.waitTextOf('title', 'Ben');
    await alice.toThread();
    await alice.writeTo('Ben');
    await alice.say('hello Ben');
    await bob.page.waitText('hello Ben');
    expect(await alice.page.textOf('to')).toBe('to Ben');
    expect(await bob.page.textOf('from')).toBe('AZ'); // Bob knows nothing of it
  });

  it('take back deletes what they have not received, and nothing they have', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await alice.writeTo('BB');
    await alice.say('you have this one');
    await bob.page.waitText('you have this one');

    await bob.disconnect();
    await alice.say('taken back');
    await alice.page.waitText('taken back');
    await pause(300);
    await alice.openContact('BB');
    await alice.page.click('take-back');
    await alice.page.waitText('Deleted the messages they had not received yet');
    await alice.toThread();
    await alice.say('sent after');

    await bob.connect();
    await bob.page.waitText('sent after');
    const shown = await bob.page.text();
    expect(shown).toContain('you have this one');
    expect(shown).not.toContain('taken back');
  });

  it('asks before removing, and removing reaches both sides', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await alice.writeTo('BB');
    await alice.say('before we part');
    await bob.page.waitText('before we part');
    await bob.writeTo('AZ');

    // Answered no: still contacts.
    await alice.openContact('BB');
    await alice.page.click('remove');
    await pause(500);
    expect(await alice.page.textOf('title')).toBe('BB');

    alice.page.acceptDialogs();
    await alice.page.click('remove');
    await alice.page.waitTextOf('notice', 'Removed BB');
    await alice.page.waitText('Nobody yet');
    await alice.toThread();
    await alice.page.waitText('Nothing said'); // what was said with them is off the screen
    expect(await alice.page.textOf('target')).toContain('To: choose');

    // Bob is not told; his list and his thread just follow.
    await bob.page.waitText('Nothing said');
    await bob.page.waitTextOf('target', 'To: choose');
    await bob.page.click('people');
    await bob.page.waitText('Nobody yet');
  });
});

describe('files', () => {
  /** How many bytes the picture on a page really holds. */
  const pictureBytes = (person: { page: { evaluate<T>(e: string): Promise<T> } }) =>
    person.page.evaluate<number>(
      `(async () => {
        const shown = [...document.querySelectorAll('[data-testid="picture"]')].at(-1);
        const img = shown.querySelector('img') ?? shown;
        const src = img.src ?? getComputedStyle(shown.querySelector('div') ?? shown).backgroundImage.slice(5, -2);
        return (await (await fetch(src)).arrayBuffer()).byteLength;
      })()`,
    );

  it('sends a picture each way, shown whole, and the backend keeps nothing after', async () => {
    const { statSync } = await import('node:fs');
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);

    await alice.writeTo('BB');
    await alice.page.choose('send-file', PICTURE);
    await bob.page.waitFor('file-kept', 20_000);
    await bob.page.waitFor('picture');
    await bob.page.waitText('icon.png');
    expect(await pictureBytes(bob)).toBe(statSync(PICTURE).size);
    // The only receiver has it: gone from the backend (D24).
    expect(world.storedFiles()).toEqual([]);

    await bob.writeTo('AZ');
    await bob.page.choose('send-file', SMALL_PICTURE);
    await alice.page.waitText('favicon.png', 20_000);
    await alice.page.waitText('verified');
    expect(await pictureBytes(alice)).toBe(statSync(SMALL_PICTURE).size);
    expect(world.storedFiles()).toEqual([]);
  });

  it('what the backend holds is not the picture', async () => {
    const { readFileSync } = await import('node:fs');
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await bob.disconnect();

    await alice.writeTo('BB');
    await alice.page.choose('send-file', PICTURE);
    await alice.page.waitText('sent', 20_000);
    const [stored] = world.storedFiles();
    expect(stored).toBeDefined();
    const bytes = readFileSync(stored!);
    expect(bytes.subarray(0, 4).toString('latin1')).not.toBe('\x89PNG');
    expect(stored).not.toContain('icon');
  });

  it('refuses a file altered on the backend, and keeps nothing of it', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await bob.disconnect();

    await alice.writeTo('BB');
    await alice.page.choose('send-file', PICTURE);
    await alice.page.waitText('sent', 20_000);

    // One byte changed, in the middle, where the backend keeps it.
    const [stored] = world.storedFiles();
    const file = openSync(stored!, 'r+');
    const byte = Buffer.alloc(1);
    readSync(file, byte, 0, 1, 5000);
    byte[0] = byte[0]! ^ 0xff;
    writeSync(file, byte, 0, 1, 5000);
    closeSync(file);

    await bob.connect();
    await bob.page.waitFor('file-failed', 20_000);
    await bob.page.waitText('it is not the file that was sent');
    expect(await bob.page.has('picture')).toBe(false);
    expect(await bob.page.has('get-file')).toBe(false); // asking again cannot help
    // Alice learns he read the message, never that he has the file: he does not.
    await alice.page.waitText('read');
    await pause(1000);
    expect(await alice.page.has('file-had')).toBe(false);
  });

  it('tells the sender when they have the file, apart from when they read the message', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await bob.page.click('people'); // Bob's phone fetches the picture; Bob is not looking

    await alice.writeTo('BB');
    await alice.page.choose('send-file', PICTURE);
    await alice.page.waitFor('file-had', 20_000);
    expect(await alice.page.textOf('file-had')).toBe('they have the file');
    await pause(1000);
    expect(await alice.page.text()).not.toContain('read'); // had, not read

    await bob.toThread();
    await bob.page.waitFor('picture');
    await alice.page.waitText('read');
    expect(await alice.page.has('file-had')).toBe(true);
  });

  it('tells a sender who closed the app that they have the file, by when it was sent', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    await world.meet(alice, bob);
    await bob.disconnect();

    await alice.writeTo('BB');
    await alice.page.choose('send-file', PICTURE);
    await alice.page.waitText('sent', 20_000);
    await pause(1100); // the app must open in a later second than the file was sent
    await alice.restart();

    await bob.connect();
    await bob.page.waitFor('file-kept', 20_000);
    await alice.page.waitText('BB has your file sent today at');
    await alice.page.waitText('BB read your message sent today at');
  });
});
