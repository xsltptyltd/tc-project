// Naming a group and its members, without the backend or a stranger learning anything
// (design/DECISIONS.md D28).
//
// A group exists only on the devices of its members. Its creator makes its id, and an
// invitation — an ordinary encrypted message — lists who is in it. The list holds tags,
// not device ids: a tag is a hash of the group and one member's device id, so a device
// recognises the members it already knows and cannot read the ones it does not. An
// invitation therefore introduces nobody to anybody: devices are only ever met in person
// (D3, D20).
import nacl from 'tweetnacl';
import type { DeviceId, GroupId } from 'tc-protocol';
import { fromBase64Url, toBase64Url, utf8Encode } from './encoding';

/** Bytes of randomness in a group id. */
export const GROUP_ID_BYTES = 16;

/** A fresh group id, base64url: 16 random bytes. */
export function newGroupId(): GroupId {
  return toBase64Url(nacl.randomBytes(GROUP_ID_BYTES));
}

/** True for what `newGroupId` makes: 16 bytes, canonical base64url. */
export function isGroupId(id: string): boolean {
  try {
    return fromBase64Url(id).length === GROUP_ID_BYTES;
  } catch {
    return false;
  }
}

/**
 * How an invitation names `member` in the group `id` made by `creator`: the first 32 bytes
 * of SHA-512 over the three. Device ids are 32 random bytes, so the tag says nothing to
 * someone who does not already have the device id to try; and it is bound to the group,
 * so one person's tags in two groups cannot be matched up.
 */
export function groupMemberTag(creator: DeviceId, id: GroupId, member: DeviceId): string {
  return toBase64Url(nacl.hash(utf8Encode(`tc-group-member-v1:${creator}:${id}:${member}`)).subarray(0, 32));
}
