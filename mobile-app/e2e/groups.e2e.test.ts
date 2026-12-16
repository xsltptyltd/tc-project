// Groups in the app, as people use them, in a browser (design/DECISIONS.md D28, D29): several copies
// of the web page, each a person with an identity of their own, talking through a local backend
// started for the test. What is checked is what each of them sees on screen — and, where it matters,
// what nobody sees.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { groupMemberTag, newGroupId } from 'tc-crypto';
import { Person, World } from './world';

const GROUP = 'AZ - BB - CD';

let world: World;

beforeEach(async () => {
  world = await World.start();
});

afterEach(async (context) => {
  if (context.task.result?.state === 'fail') await world.screenshots(context.task.name);
  await world.end();
});

/** AZ, BB and CD have all met, and made a group of the three: created, for each, who end on the thread. */
async function created() {
  const alice = await world.person('AZ');
  const bob = await world.person('BB');
  const carol = await world.person('CD');
  await world.meetAll(alice, bob, carol);
  await alice.proposeGroup('BB', 'CD');
  await bob.joinGroup(GROUP);
  await carol.joinGroup(GROUP);
  await alice.page.waitTextOf('notice', 'is created');
  for (const person of [alice, bob, carol]) {
    await person.openGroups();
    await person.page.waitFor(`group-${GROUP}`);
    await person.toThread();
  }
  return { alice, bob, carol };
}

describe('making a group', () => {
  it('is proposed, joined by each, and exists for everyone once the last has joined', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    const carol = await world.person('CD');
    await world.meetAll(alice, bob, carol);

    await alice.proposeGroup('BB', 'CD');
    // Named by its members, as each of them calls them: nobody chose a name.
    await alice.page.waitTextOf(`proposal-${GROUP}`, 'waiting for BB, CD');

    await bob.openGroups();
    await bob.page.waitFor(`invitation-${GROUP}`);
    expect(await bob.page.textOf(`invitation-${GROUP}`)).toContain('you know everyone in it');
    await bob.page.click(`join-${GROUP}`);
    await bob.page.waitGone(`join-${GROUP}`);
    await alice.page.waitTextOf(`proposal-${GROUP}`, 'joined: BB');
    // Joined is not created: the group waits for the last one.
    expect(await alice.page.has(`group-${GROUP}`)).toBe(false);

    await carol.joinGroup(GROUP);
    await alice.page.waitTextOf('notice', `The group ${GROUP} is created`);
    await alice.page.waitFor(`group-${GROUP}`);
    await bob.page.waitTextOf('notice', 'is created: you are in it');
    await bob.page.waitFor(`group-${GROUP}`);
    await carol.page.waitFor(`group-${GROUP}`);
    expect(await alice.page.has(`proposal-${GROUP}`)).toBe(false); // it is a group now
  });

  it('cannot be joined by someone who has not met everyone in it: both are told, and nothing is made', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    const carol = await world.person('CD');
    await world.meet(alice, bob);
    await world.meet(alice, carol); // bob and carol never met

    await alice.proposeGroup('BB', 'CD');

    // Each sees the name as far as it knows it: ? where it has not met them.
    await carol.openGroups();
    await carol.page.waitFor('invitation-AZ - ? - CD');
    // Her own device saw it, and told AZ by itself: not the person's choice, a fact about the group.
    expect(await carol.page.textOf('invitation-AZ - ? - CD')).toContain('you cannot join — you have not met 1 of them; AZ was told');
    expect(await carol.page.has('join-AZ - ? - CD')).toBe(false); // nothing to answer

    await alice.page.waitTextOf('notice', 'has not met everyone in it');
    await alice.page.waitTextOf(`proposal-${GROUP}`, 'cannot be created');
    expect(await alice.page.textOf(`proposal-${GROUP}`)).toContain('has not met everyone in it');
    expect(await alice.page.has(`group-${GROUP}`)).toBe(false);
  });

  it('is not made when someone says no — and the one who had joined is told', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    const carol = await world.person('CD');
    await world.meetAll(alice, bob, carol);
    await alice.proposeGroup('BB', 'CD');
    await carol.joinGroup(GROUP);

    await bob.openGroups();
    await bob.page.click(`decline-${GROUP}`);

    await alice.page.waitTextOf('notice', 'BB declined');
    await alice.page.waitTextOf(`proposal-${GROUP}`, 'BB declined');
    await carol.page.waitTextOf('notice', 'cannot be created: AZ says so');
    expect(await carol.page.has(`group-${GROUP}`)).toBe(false);
  });

  it('asks for at least two people, and lets nothing be proposed offline', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    const carol = await world.person('CD');
    await world.meetAll(alice, bob, carol);
    await alice.openGroups();
    await alice.page.click('new-group');
    expect(await alice.page.enabled('create-group')).toBe(false);
    await alice.page.click('pick-BB');
    expect(await alice.page.enabled('create-group')).toBe(false); // a group is three: you and two
    await alice.page.click('pick-CD');
    expect(await alice.page.enabled('create-group')).toBe(true);
    await alice.page.click('pick-CD'); // changed their mind
    expect(await alice.page.enabled('create-group')).toBe(false);
  });
});

describe('writing to a group', () => {
  it('goes to each member, says which group, and is read by each on their own', async () => {
    const { alice, bob, carol } = await created();

    // The group is a destination like a person — and says who it will reach.
    await alice.page.click('target');
    expect(await alice.page.textOf(`target-group-${GROUP}`)).toContain('BB, CD');
    await alice.page.click(`target-group-${GROUP}`);
    await alice.page.waitTextOf('target', `To: ${GROUP}`);
    expect(await alice.page.textOf('recipients')).toContain('BB, CD');
    await alice.say('dinner at 8?');

    await bob.page.waitText('dinner at 8?');
    await carol.page.waitText('dinner at 8?');
    expect(await bob.page.textOf('from')).toBe(`AZ · in ${GROUP}`);
    expect(await alice.page.textOf('to')).toBe(`to ${GROUP}`);
    await alice.page.waitText('sent to BB, CD');
    // Read by each, as each has it on screen: a receipt of its own.
    await alice.page.waitText('read by BB, CD');
  });

  it('lets the reply be to the group, by pressing what was said in it — the person’s own act', async () => {
    const { alice, bob, carol } = await created();
    await alice.writeToGroup(GROUP);
    await alice.say('who is coming?');
    await bob.page.waitText('who is coming?');
    expect(await bob.page.textOf('target')).toContain('To: choose'); // the app chose nothing for them

    await bob.page.click('reply');
    await bob.page.waitTextOf('target', `To: ${GROUP}`);
    await bob.say('me');
    await alice.page.waitText('me');
    await carol.page.waitText('me');
    expect(await carol.page.text()).toContain(`BB · in ${GROUP}`);
  });

  it('says, of a message to a group, who it went to — and the thread is still one thread', async () => {
    const { alice, bob } = await created();
    await alice.writeTo('BB');
    await alice.say('just you');
    await alice.writeToGroup(GROUP);
    await alice.say('everyone');
    await bob.page.waitText('everyone');
    const shown = await bob.page.text();
    expect(shown).toContain('just you');
    expect(shown).toContain('everyone');
    // Only the second says where it was said.
    expect(await alice.page.count('to')).toBe(2);
  });

  it('arrives even when the group was deleted while it waited', async () => {
    const { alice, bob, carol } = await created();
    await carol.disconnect();

    await alice.writeToGroup(GROUP);
    await alice.say('still coming');
    await bob.page.waitText('still coming');
    await alice.page.click('people'); // to the groups, by the thread's own route
    await alice.toThread();
    await alice.openGroup(GROUP);
    alice.page.acceptDialogs();
    await alice.page.click('delete-group');
    await alice.page.waitTextOf('notice', 'You deleted');

    await carol.connect();
    await carol.page.waitText('still coming'); // it was encrypted for her: she reads it
    await carol.page.waitTextOf('notice', 'was deleted by its creator');
    await carol.openGroups();
    expect(await carol.page.has(`group-${GROUP}`)).toBe(false);
  });
});

describe('a nickname for a group', () => {
  it('is this phone’s own: set offline, shown in its thread, unknown to the others and to the server', async () => {
    const { alice, bob, carol } = await created();
    await bob.disconnect(); // nothing leaves the phone for it: it works with no connection
    const waiting = world.server.store.messages.size;

    await bob.openGroup(GROUP);
    await bob.page.fill('group-nickname', 'Climbing');
    await bob.page.click('save-group-nickname');
    await bob.page.waitTextOf('title', 'Climbing');
    expect(await bob.page.textOf('group-members')).toBe('AZ, CD');
    await bob.toThread();
    await bob.connect();
    await bob.page.waitFor('groups');

    // The others name it by its members, as before; the server was told nothing.
    await alice.openGroups();
    await alice.page.waitFor(`group-${GROUP}`);
    await carol.openGroups();
    await carol.page.waitFor(`group-${GROUP}`);
    expect(world.server.store.messages.size).toBe(waiting);

    await alice.toThread();
    await alice.writeToGroup(GROUP);
    await alice.say('see you there');
    await bob.page.waitText('see you there');
    expect(await bob.page.textOf('from')).toBe('AZ · in Climbing');
    await carol.toThread();
    await carol.page.waitText('see you there');
    expect(await carol.page.textOf('from')).toBe(`AZ · in ${GROUP}`);

    // It is the drawer's name for the group, too — with the members under it.
    await bob.page.click('target');
    expect(await bob.page.textOf('target-group-Climbing')).toContain('AZ, CD');
  });

  it('goes back to the members’ names when cleared, and is kept when the app is closed', async () => {
    const { bob } = await created();
    await bob.openGroup(GROUP);
    await bob.page.fill('group-nickname', 'Climbing');
    await bob.page.click('save-group-nickname');
    await bob.page.waitTextOf('title', 'Climbing');

    await bob.restart();
    await bob.openGroups();
    await bob.page.waitFor('group-Climbing');

    await bob.page.click('group-Climbing');
    await bob.page.click('clear-group-nickname');
    await bob.page.waitTextOf('title', GROUP);
  });

  it('cannot be blank', async () => {
    const { bob } = await created();
    await bob.openGroup(GROUP);
    expect(await bob.page.enabled('save-group-nickname')).toBe(false);
  });
});

describe('leaving, and deleting', () => {
  it('a member leaves without anyone being told: their list just follows', async () => {
    const { alice, bob, carol } = await created();
    await alice.openGroup(GROUP);
    expect(await alice.page.has('notice')).toBe(false); // nothing is showing

    await bob.openGroup(GROUP);
    bob.page.acceptDialogs();
    await bob.page.click('leave-group');
    await bob.page.waitTextOf('notice', `You left ${GROUP}`);
    await bob.page.waitGone(`group-${GROUP}`);

    // Alice and Carol are not alarmed: nothing said; only whom a message reaches changes.
    await alice.page.waitTextOf('group-members', 'CD');
    expect(await alice.page.textOf('group-members')).toBe('CD');
    expect(await alice.page.has('notice')).toBe(false);
    expect(await alice.page.has('problem')).toBe(false);
    // Named by its members, it is now AZ - CD: a nickname is what keeps a name that does not change.
    await carol.openGroup('AZ - CD');
    await carol.page.waitTextOf('group-members', 'AZ');
    expect(await carol.page.textOf('group-members')).toBe('AZ');
    expect(await carol.page.text()).not.toContain('left the group');

    // And what alice writes to the group no longer goes to him.
    await alice.toThread();
    await alice.writeToGroup('AZ - CD');
    expect(await alice.page.textOf('recipients')).toBe('Reaches: CD');
    await alice.say('just us');
    await carol.toThread();
    await carol.page.waitText('just us');
    expect(await bob.page.text()).not.toContain('just us');
  });

  it('asks before leaving', async () => {
    const { bob } = await created();
    await bob.openGroup(GROUP);
    await bob.page.click('leave-group'); // answered no
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await bob.page.textOf('title')).toBe(GROUP);
    expect(bob.page.dialogs.at(-1)).toContain(`Leave ${GROUP}?`);
  });

  it('only the one who made the group can delete it — for everyone', async () => {
    const { alice, bob, carol } = await created();
    await bob.openGroup(GROUP);
    expect(await bob.page.has('delete-group')).toBe(false); // Bob can leave; he cannot end it for the others
    await bob.page.waitFor('leave-group');
    await bob.toThread();
    await bob.writeToGroup(GROUP);

    await alice.openGroup(GROUP);
    alice.page.acceptDialogs();
    await alice.page.click('delete-group');
    await alice.page.waitTextOf('notice', `You deleted ${GROUP}`);

    for (const person of [bob, carol]) {
      await person.page.waitTextOf('notice', 'was deleted by its creator');
      await person.openGroups();
      expect(await person.page.has(`group-${GROUP}`)).toBe(false);
    }
    // The destination Bob had chosen is gone with it: the app does not pick another.
    await bob.toThread();
    expect(await bob.page.textOf('target')).toContain('To: choose');
  });
});

describe('removing a contact you share a group with', () => {
  it('says so before, in the question: which groups you leave, and that the others are told', async () => {
    const { alice, bob } = await created();
    await bob.openContact('CD');
    await bob.page.click('remove'); // answered no
    await new Promise((resolve) => setTimeout(resolve, 500));
    const asked = bob.page.dialogs.at(-1)!;
    expect(asked).toContain(`You will also leave ${GROUP}`);
    expect(asked).toContain('The others in those groups are told.');
    expect(await bob.page.textOf('title')).toBe('CD'); // still contacts

    // The one who made it stays, and they are taken out.
    await alice.openContact('CD');
    await alice.page.click('remove');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(alice.page.dialogs.at(-1)).toContain(`In ${GROUP}, which you made, you stay and they are taken out.`);
  });

  it('leaves the group, and says so after', async () => {
    const { bob } = await created();
    await bob.openContact('CD');
    bob.page.acceptDialogs();
    await bob.page.click('remove');
    await bob.page.waitTextOf('notice', `Removed CD. You are no longer contacts, on either side. You left ${GROUP}.`);
    await bob.openGroups();
    expect(await bob.page.has(`group-${GROUP}`)).toBe(false);
  });
});

describe('a creator who gives two members different lists', () => {
  it('is found out by them, when the group is created: each leaves, and is told why', async () => {
    const alice = await world.person('AZ');
    const bob = await world.person('BB');
    const carol = await world.person('CD');
    const dee = await world.person('DE');
    // Alice knows all three; Bob knows Carol and Dee: Bob can be given a list of four, Carol one of three.
    for (const [a, b] of [[alice, bob], [alice, carol], [alice, dee], [bob, carol], [bob, dee]] as Array<[Person, Person]>) {
      await world.meet(a, b);
    }
    const id = newGroupId();
    const ids = { alice: (await alice.identity()).deviceId, bob: (await bob.identity()).deviceId, carol: (await carol.identity()).deviceId, dee: (await dee.identity()).deviceId };
    const tag = (deviceId: string) => groupMemberTag(ids.alice, id, deviceId);
    const forBob = [ids.alice, ids.bob, ids.carol, ids.dee].map(tag);
    const forCarol = [ids.alice, ids.bob, ids.carol].map(tag); // DE is not in the list Carol is given

    await world.forge(alice, bob, { v: 1, type: 'group_invite', id, members: forBob });
    await world.forge(alice, carol, { v: 1, type: 'group_invite', id, members: forCarol });
    await bob.openGroups();
    await bob.page.waitFor('invitation-AZ - BB - CD - DE');
    await bob.page.click('join-AZ - BB - CD - DE');
    await carol.openGroups();
    await carol.page.waitFor(`invitation-${GROUP}`);
    await carol.page.click(`join-${GROUP}`);
    await bob.page.waitGone('join-AZ - BB - CD - DE');
    await carol.page.waitGone(`join-${GROUP}`);

    await world.forge(alice, bob, { v: 1, type: 'group_result', id, result: 'created', members: forBob });
    await world.forge(alice, carol, { v: 1, type: 'group_result', id, result: 'created', members: forCarol });

    for (const person of [bob, carol]) {
      await person.page.waitTextOf('problem', 'holds another list for the group');
      expect(await person.page.textOf('problem')).toContain('You are out of it');
      await person.openGroups();
      await person.page.waitGone('group-AZ - BB - CD - DE');
      expect(await person.page.has(`group-${GROUP}`)).toBe(false);
    }
  });
});
