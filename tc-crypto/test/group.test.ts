import { beforeAll, describe, expect, it } from 'vitest';
import { GroupIdSchema, GroupMemberTagSchema, GroupRefSchema } from 'tc-protocol';
import { generateIdentity, groupFingerprint, groupMemberTag, groupRef, init, isGroupId, newGroupId } from '../src';

beforeAll(() => init());

describe('newGroupId', () => {
  it('makes a fresh id each time, in the shape the protocol expects', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newGroupId()));
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(GroupIdSchema.safeParse(id).success).toBe(true);
      expect(isGroupId(id)).toBe(true);
    }
  });

  it('recognises only what it makes', () => {
    expect(isGroupId('short')).toBe(false);
    expect(isGroupId('!'.repeat(22))).toBe(false);
    expect(isGroupId('A'.repeat(43))).toBe(false);
  });
});

describe('groupMemberTag', () => {
  const [creator, member, other] = [generateIdentity().deviceId, generateIdentity().deviceId, generateIdentity().deviceId];
  const id = newGroupId();

  it('is the same for the same group and member, and fits the protocol', () => {
    const tag = groupMemberTag(creator, id, member);
    expect(groupMemberTag(creator, id, member)).toBe(tag);
    expect(GroupMemberTagSchema.safeParse(tag).success).toBe(true);
  });

  it('differs by member, by group and by creator', () => {
    const tag = groupMemberTag(creator, id, member);
    expect(groupMemberTag(creator, id, other)).not.toBe(tag);
    expect(groupMemberTag(creator, newGroupId(), member)).not.toBe(tag);
    expect(groupMemberTag(other, id, member)).not.toBe(tag);
  });

  it('does not contain the device id', () => {
    expect(groupMemberTag(creator, id, member)).not.toContain(member.slice(0, 10));
  });
});

describe('groupRef and groupFingerprint (D29)', () => {
  const [creator, a, b, c] = Array.from({ length: 4 }, () => generateIdentity().deviceId);
  const id = newGroupId();
  const tags = [creator, a, b].map((d) => groupMemberTag(creator, id, d));

  it('a ref is the creator’s own tag: members make it, and it fits the protocol', () => {
    expect(groupRef(creator, id)).toBe(groupMemberTag(creator, id, creator));
    expect(GroupRefSchema.safeParse(groupRef(creator, id)).success).toBe(true);
    expect(groupRef(creator, newGroupId())).not.toBe(groupRef(creator, id));
  });

  it('a fingerprint is the same for the same people in any order', () => {
    const fp = groupFingerprint(creator, id, tags);
    expect(GroupMemberTagSchema.safeParse(fp).success).toBe(true);
    expect(groupFingerprint(creator, id, [...tags].reverse())).toBe(fp);
  });

  it('differs when anyone is added or swapped, or for another group or creator', () => {
    const fp = groupFingerprint(creator, id, tags);
    expect(groupFingerprint(creator, id, [...tags, groupMemberTag(creator, id, c)])).not.toBe(fp);
    expect(groupFingerprint(creator, id, [...tags.slice(0, 2), groupMemberTag(creator, id, c)])).not.toBe(fp);
    expect(groupFingerprint(creator, id, tags.slice(0, 2))).not.toBe(fp);
    expect(groupFingerprint(creator, newGroupId(), tags)).not.toBe(fp);
    expect(groupFingerprint(a, id, tags)).not.toBe(fp);
  });
});
