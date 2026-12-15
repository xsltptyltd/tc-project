import { beforeAll, describe, expect, it } from 'vitest';
import { GroupIdSchema, GroupMemberTagSchema } from 'tc-protocol';
import { generateIdentity, groupMemberTag, init, isGroupId, newGroupId } from '../src';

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
