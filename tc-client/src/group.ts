// Groups, as far as a device can tell before anyone has joined (design/DECISIONS.md D28).
//
// A group is made of people who all met each other in person: every member is a contact
// of every other. Who is whose contact is known in exactly one place that can be trusted
// — each device's own contact book (D20) — so whether a group can exist is decided
// there, member by member, and nowhere else:
//
//   - the creator checks its own contacts: it can only invite people it met;
//   - each invitee checks that it has met everyone else, and only it can.
//
// Nobody asks the backend, which is a gateway (D19): it is not told a group exists, and it
// may not hold every contact anyway. Nobody asks a member about another member either:
// the answer would say whether two people know each other, to someone they never told.
import { groupMemberTag } from 'tc-crypto';
import type { DeviceId, GroupId, GroupInvitePayload, GroupRef } from 'tc-protocol';
import { nameOf, type Contact } from './contacts';
import type { Group } from './group-book';
import { stateOfInvitation, type InvitationState, type StoredInvitation } from './invitation-book';
import { stateOf, type Proposal, type ProposalState } from './proposals';

/**
 * How a group is found in this device's storage: its creator and its id, hashed — so that
 * two creators' ids cannot meet, and the creator's device id is not a key (D21).
 */
export const groupKey = (creator: DeviceId, id: GroupId): string => groupMemberTag(creator, id, creator);

/** Between the names of a group's members, in the group's own name (D28). */
export const GROUP_NAME_SEPARATOR = ' - ';

/** What a member that this device cannot name — it has not met them — is called in a group's name. */
export const UNKNOWN_MEMBER = '?';

/**
 * A group's name as it appears to this device's person (D28): every member's initials — or
 * the nickname this device gave them — in the order the creator listed them, separated by
 * " - ": `AZ - BB - CD`. Made on each device, from its own names for people (D13); so the
 * same group may have different names on different devices, as one person has. There is no
 * name to choose, and none to send.
 */
export const groupNameOf = (names: string[]): string => names.join(GROUP_NAME_SEPARATOR);

/** The longest nickname a group is given on a device. */
export const GROUP_NICKNAME_MAX_LENGTH = 48;

/** A nickname for a group that cannot be used: blank, too long, or the name another group has here. */
export class GroupNicknameRefused extends Error {
  override name = 'GroupNicknameRefused';
}

/** A group request that cannot be made: nothing was sent. */
export class GroupRefused extends Error {
  override name = 'GroupRefused';
}

/** Someone in a group this device knows: who, and what this device calls them (D13). */
export interface GroupMember {
  deviceId: DeviceId;
  name: string;
}

/**
 * A group this device is asked to join, and whether it can. Only what this device itself
 * knows: the creator, and the members it has met.
 */
export interface GroupInvitation {
  /** the message that carried it */
  messageId: string;
  /** A group is known by its creator and this id: the id alone is the creator's to choose. */
  creator: GroupMember;
  groupId: GroupId;
  /**
   * The group's name on this device (D28): everyone's names, in the creator's order, this
   * device's own initials for itself — and `?` for each member it has not met, which is all
   * it can say of them.
   */
  name: string;
  /** Everyone else in the group that this device has met, the creator among them. */
  members: GroupMember[];
  /**
   * How many of the others this device has not met, so cannot name — one more is enough
   * not to join. It is all this device can know of them: it is told no more.
   */
  strangers: number;
  /** Whether this device's own tag is in the list: a list that leaves it out is not about it. */
  listed: boolean;
  /**
   * Whether this device can join: it is in the group's list, and it has met everyone else
   * in it (D28). False means nobody else needs to be asked, and nobody is told why.
   */
  joinable: boolean;
}

/**
 * What an invitation means to one device: `creator` sent `invite` to `self` — whom this
 * device calls `selfName` — and `contacts` are everyone `self` has met. Nothing else is read — not the backend, and not the list
 * as the creator sees it.
 *
 * The list holds tags, so each contact is looked for by its own tag: a member `self` has
 * not met stays a number. Joinable only if `self`'s own tag is there, the creator's too
 * (it sent this, so it must say it is in it), and no tag is left over.
 */
export function examineInvitation(
  messageId: string,
  self: DeviceId,
  selfName: string,
  creator: Contact,
  invite: Pick<GroupInvitePayload, 'id' | 'members'>,
  contacts: Contact[],
): GroupInvitation {
  const tags = new Set(invite.members);
  const tagOf = (deviceId: DeviceId) => groupMemberTag(creator.deviceId, invite.id, deviceId);

  const inIt = tags.has(tagOf(self));
  const known = contacts.filter((c) => c.deviceId !== self && tags.has(tagOf(c.deviceId)));
  const creatorIn = known.some((c) => c.deviceId === creator.deviceId);
  const strangers = Math.max(0, invite.members.length - (inIt ? 1 : 0) - known.length);
  // In the creator's order: itself as itself, who it knows by its own name for them.
  const names = invite.members.map((tag) => {
    if (tag === tagOf(self)) return selfName;
    const member = known.find((c) => tagOf(c.deviceId) === tag);
    return member ? nameOf(member) : UNKNOWN_MEMBER;
  });

  return {
    messageId,
    creator: { deviceId: creator.deviceId, name: nameOf(creator) },
    groupId: invite.id,
    name: groupNameOf(names),
    members: known.map((c) => ({ deviceId: c.deviceId, name: nameOf(c) })),
    strangers,
    listed: inIt,
    joinable: inIt && creatorIn && strangers === 0,
  };
}

/**
 * A group this device proposed, as its creator is told of it (D28). All or nothing: one
 * invitee that cannot join, and it cannot be created.
 */
export interface GroupStatus {
  groupId: GroupId;
  /** Everyone's names, as this device calls them, itself first: `AZ - BB - CD` (D28). */
  name: string;
  state: ProposalState;
  /** Everyone asked, as this device knows them now. */
  invited: GroupMember[];
  /**
   * Those who said they cannot join: they have not met everyone else in the group. Said
   * by each one's device, of itself; not who they have not met, which nobody says.
   */
  cannotJoin: GroupMember[];
  /** Those who joined. When every one of `invited` has, the group is created. */
  joined: GroupMember[];
  /** Those who declined: a choice — the group then cannot be created. */
  declined: GroupMember[];
  /** Those whose invitation never went, so the group could not be created: the backend refused it. */
  unsent: GroupMember[];
  /**
   * Those whose person has seen the invitation (D28) — said by their device, when the person
   * said so, in an invitation receipt. Not that they will join, nor that they can.
   */
  seen: GroupMember[];
}

/**
 * A proposal as `GroupStatus`: names from `contacts`, and anyone no longer a contact left
 * out. The name is this device's own name for itself, then the people it asked (D28).
 */
export function statusOf(proposal: Proposal, selfName: string, contacts: Contact[], now: number): GroupStatus {
  const named = (ids: DeviceId[]): GroupMember[] =>
    ids.flatMap((deviceId) => {
      const contact = contacts.find((c) => c.deviceId === deviceId);
      return contact ? [{ deviceId, name: nameOf(contact) }] : [];
    });
  return {
    groupId: proposal.id,
    name: groupNameOf([selfName, ...named(proposal.invitees).map((m) => m.name)]),
    state: stateOf(proposal, now),
    invited: named(proposal.invitees),
    cannotJoin: named(proposal.cannotJoin),
    joined: named(proposal.joined),
    declined: named(proposal.declined),
    unsent: named(proposal.unsent),
    seen: named(proposal.seen),
  };
}

/** An invitation this device holds, as its person sees it now (D28). */
export interface InvitationView extends GroupInvitation {
  /**
   * Where it stands — `invited` is the one waiting for an answer; `expired` one whose day
   * passed. Otherwise what the person did, or how the group ended.
   */
  state: InvitationState;
  /** epoch seconds, this device's clock */
  receivedAt: number;
}

/**
 * A stored invitation as what it means to this device now: named, and joinable, from the
 * contacts it has today. Undefined if its creator is no longer a contact (D21).
 */
export function viewOfInvitation(
  stored: StoredInvitation,
  self: DeviceId,
  selfName: string,
  contacts: Contact[],
  now: number,
): InvitationView | undefined {
  const creator = contacts.find((c) => c.deviceId === stored.creator);
  if (!creator) return undefined;
  return {
    ...examineInvitation(stored.messageId, self, selfName, creator, { id: stored.id, members: stored.tags }, contacts),
    state: stateOfInvitation(stored, now),
    receivedAt: stored.receivedAt,
  };
}

/** A group this device is in (D28): named by its members, as this device calls them. */
export interface GroupView {
  id: GroupId;
  /**
   * How this device's person names the group (D29): the nickname it gave it, on this device
   * only — or, without one, everyone's names (`membersName`). The name to show.
   */
  name: string;
  /** Everyone's names, as this device calls them, itself as itself: `AZ - BB - CD`. Whatever the nickname. */
  membersName: string;
  /** The nickname this device gave it, if any. The backend, and the other members, never know it. */
  nickname?: string;
  /**
   * How messages and notices name this group (`groupRef`, tc-crypto): the handle to give
   * `TcClient.sendToGroup`, `leaveGroup`, `deleteGroup` and `setGroupNickname`.
   */
  ref: GroupRef;
  /** Who proposed it, unless they are no longer a contact — or it is this device. See `madeByMe`. */
  creator?: GroupMember;
  /**
   * Whether this device made the group (D29): only then can it delete it for everyone. `creator` is
   * about the others, so it is never this device.
   */
  madeByMe: boolean;
  /** Everyone but this device, in the creator's order. */
  members: GroupMember[];
  createdAt: number;
}

export function viewOfGroup(group: Group, self: DeviceId, selfName: string, contacts: Contact[]): GroupView {
  const others: GroupMember[] = [];
  const names = group.roster.map((deviceId) => {
    if (deviceId === self) return selfName;
    const contact = contacts.find((c) => c.deviceId === deviceId);
    const name = contact ? nameOf(contact) : UNKNOWN_MEMBER;
    others.push({ deviceId, name });
    return name;
  });
  const creator = others.find((m) => m.deviceId === group.creator);
  const membersName = groupNameOf(names);
  return {
    id: group.id,
    name: group.nickname ?? membersName,
    membersName,
    ...(group.nickname && { nickname: group.nickname }),
    madeByMe: group.creator === self,
    ref: group.ref,
    ...(creator && { creator }),
    members: others,
    createdAt: group.createdAt,
  };
}
