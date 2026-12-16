// A picture shared with a group, in the app, in a browser (design/DECISIONS.md D23, D24, D29): encrypted
// once with one key for all, uploaded once, the key in a message to each member — and shown, properly, in
// everyone's chat: decoded, whole, the same picture, by the name of the group as each has it.
//
//   npm run test:e2e:group-media             these only, headless
//   npm run test:e2e:headed:group-media      these only, in windows you can watch
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { World } from './world';

/** A real picture: 1024 × 1024, 393 kB — several pieces of a file (D23), not a thumbnail. */
const PICTURE = join(import.meta.dirname, '..', 'assets', 'icon.png');
const SENT = { bytes: readFileSync(PICTURE).length, sha256: createHash('sha256').update(readFileSync(PICTURE)).digest('hex') };

let world: World;

beforeEach(async () => {
  world = await World.start();
});

afterEach(async (context) => {
  if (context.task.result?.state === 'fail') await world.screenshots(context.task.name);
  await world.end();
});

describe('a picture shared with a group', () => {
  it('is shown properly in everyone’s chat: decoded, whole, the very picture that was sent', async () => {
    const { alice, bob, carol, group } = await world.group3();

    await alice.writeToGroup(group);
    await alice.page.choose('send-file', PICTURE);

    for (const [person, who] of [[bob, 'bob'], [carol, 'carol']] as const) {
      await person.page.waitFor('file-kept', 20_000);
      await person.page.waitFor('picture');
      const picture = await person.page.picture();
      // Not a broken image: it decoded, at its real size, and is the file that was sent — byte for byte.
      expect(picture, who).toMatchObject({ width: 1024, height: 1024, bytes: SENT.bytes, sha256: SENT.sha256, onScreen: true });
      // Shown at a size worth looking at, inside the chat.
      expect(picture.shownWidth, who).toBeGreaterThan(150);
      expect(picture.shownWidth, who).toBeLessThan(420);
      // It says who, and where it was said.
      expect(await person.page.textOf('from')).toBe(`AZ · in ${group}`);
      expect(await person.page.text()).toContain('icon.png');
      expect(await person.page.text()).toContain('verified');
    }

    // The sender sees it too, from her own copy — and is told, person by person, that they have it.
    await alice.page.waitFor('picture');
    expect(await alice.page.picture()).toMatchObject({ width: 1024, height: 1024, sha256: SENT.sha256, onScreen: true });
    expect(await alice.page.textOf('to')).toBe(`to ${group}`);
    await alice.page.waitText('BB, CD have the file', 20_000);
  });

  it('is one upload, kept for whoever has not had it yet, and gone after the last', async () => {
    const { alice, bob, carol, group } = await world.group3();
    await carol.disconnect();

    await alice.writeToGroup(group);
    await alice.page.choose('send-file', PICTURE);
    await bob.page.waitFor('picture', 20_000);

    // One object on the server — the file, encrypted once — however many members; and it is not the picture.
    const stored = world.storedFiles();
    expect(stored).toHaveLength(1);
    const held = readFileSync(stored[0]!);
    expect(createHash('sha256').update(held).digest('hex')).not.toBe(SENT.sha256);
    expect(held.length).toBeGreaterThan(SENT.bytes); // ciphertext, with its pieces' overhead
    expect(held.includes(readFileSync(PICTURE).subarray(0, 64))).toBe(false);

    // Carol was away: she gets it when she is back, the same picture, by the key in her own message.
    await carol.connect();
    await carol.page.waitFor('picture', 20_000);
    expect(await carol.page.picture()).toMatchObject({ width: 1024, height: 1024, sha256: SENT.sha256, onScreen: true });
    expect(await carol.page.textOf('from')).toBe(`AZ · in ${group}`);
    await alice.page.waitText('BB, CD have the file', 20_000);
    expect(world.storedFiles()).toEqual([]); // after the last
  });

  it('goes to those who are in the group now — not to someone who left', async () => {
    const { alice, bob, carol, group } = await world.group3();
    await bob.openGroup(group);
    bob.page.acceptDialogs();
    await bob.page.click('leave-group');
    await bob.page.waitGone(`group-${group}`);
    await alice.openGroup('AZ - CD');
    await alice.page.waitTextOf('group-members', 'CD');
    await alice.toThread();

    await alice.writeToGroup('AZ - CD');
    expect(await alice.page.textOf('recipients')).toBe('Reaches: CD');
    await alice.page.choose('send-file', PICTURE);

    await carol.page.waitFor('picture', 20_000);
    expect(await carol.page.picture()).toMatchObject({ sha256: SENT.sha256, onScreen: true });
    await alice.page.waitText('CD has the file', 20_000);
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await bob.page.has('picture')).toBe(false); // he was not sent the key
    expect(world.storedFiles()).toEqual([]); // only carol had a grant
  });

  it('does not wait on a member the server has lost as a contact: the others get it, and the sender is told who did not', async () => {
    const { alice, bob, carol, group } = await world.group3();
    // The backend forgets alice and carol (it can lose its data, D21); both phones still have each other.
    await world.server.store.removeContact(await deviceId(alice), await deviceId(carol));

    await alice.writeToGroup(group);
    await alice.page.choose('send-file', PICTURE);

    await bob.page.waitFor('picture', 20_000);
    expect(await bob.page.picture()).toMatchObject({ sha256: SENT.sha256, onScreen: true });
    await alice.page.waitText('not sent to CD', 20_000);
    expect(await alice.page.text()).toContain('sent to BB');
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await carol.page.has('picture')).toBe(false);
    await alice.page.waitText('BB has the file', 20_000);
    expect(world.storedFiles()).toEqual([]); // bob alone had a grant
  });

  it('names the group as each member does: a nickname is one phone’s own', async () => {
    const { alice, bob, carol, group } = await world.group3();
    await bob.openGroup(group);
    await bob.page.fill('group-nickname', 'Climbing');
    await bob.page.click('save-group-nickname');
    await bob.page.waitTextOf('title', 'Climbing');
    await bob.toThread();

    await alice.writeToGroup(group);
    await alice.page.choose('send-file', PICTURE);

    await bob.page.waitFor('picture', 20_000);
    await carol.page.waitFor('picture', 20_000);
    expect(await bob.page.textOf('from')).toBe('AZ · in Climbing');
    expect(await carol.page.textOf('from')).toBe(`AZ · in ${group}`);
    // The same picture in both, whatever each calls the group.
    expect((await bob.page.picture()).sha256).toBe((await carol.page.picture()).sha256);
  });

  it('replying to a picture is replying to the group: pressing it chooses the group — the person’s act', async () => {
    const { alice, bob, carol, group } = await world.group3();
    await alice.writeToGroup(group);
    await alice.page.choose('send-file', PICTURE);
    await bob.page.waitFor('picture', 20_000);
    expect(await bob.page.textOf('target')).toContain('To: choose'); // the app chose nothing for them

    await bob.page.click('reply');
    await bob.page.waitTextOf('target', `To: ${group}`);
    await bob.say('lovely');
    await alice.page.waitText('lovely');
    await carol.page.waitText('lovely');
    expect(await carol.page.text()).toContain(`BB · in ${group}`);
  });

  it('a file that is not a picture is a name and a size, in everyone’s chat — and is shared the same way', async () => {
    const { alice, bob, carol, group } = await world.group3();
    const notes = join(tmpdir(), `plan-${Date.now()}.txt`);
    writeFileSync(notes, 'the plan for saturday\n'.repeat(100));
    try {
      await alice.writeToGroup(group);
      await alice.page.choose('send-file', notes);
      for (const person of [bob, carol]) {
        await person.page.waitFor('file-kept', 20_000);
        await person.page.waitText('plan-');
        expect(await person.page.has('picture')).toBe(false);
        expect(await person.page.textOf('from')).toBe(`AZ · in ${group}`);
      }
      await alice.page.waitText('BB, CD have the file', 20_000);
      expect(world.storedFiles()).toEqual([]);
    } finally {
      rmSync(notes, { force: true });
    }
  });
});

/** A person's device id, read from their page: the backend is addressed by it. */
async function deviceId(person: { identity(): Promise<{ deviceId: string }> }): Promise<string> {
  return (await person.identity()).deviceId;
}
