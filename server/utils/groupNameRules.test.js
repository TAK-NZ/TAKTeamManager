const fc = require('fast-check');
const { containsReservedGroupToken, groupNameKey, classifyGroupReuse } = require('./groupNameRules');
const { deriveTeamChannelName } = require('./teamChannelGroupName');
const { toAsciiIdentifier } = require('./asciiNormalize');
describe('containsReservedGroupToken', () => {
  it.each(['Ops_READ', 'x_WRITE y', 'a_read', 'A_Write', 'Team_READ_2', '_WRITE'])('%p contains one', (name) => {
    expect(containsReservedGroupToken(name)).toBe(true);
  });
  it.each(['Ops', 'READ', 'WRITE', 'read only', 'a_ READ', 'thread', 'Ngā Tai ki te Puku', '', 'Ops - READ', 'x_RE AD'])('%p does not', (name) => {
    expect(containsReservedGroupToken(name)).toBe(false);
  });
  it('is false for anything that is not a string, and never throws', () => {
    fc.assert(fc.property(fc.anything(), (value) => {
      const result = containsReservedGroupToken(value);
      expect(typeof result).toBe('boolean');
      if (typeof value !== 'string') expect(result).toBe(false);
    }));
  });
  it('is true exactly when the name has an underscore followed by READ or WRITE in any case', () => {
    fc.assert(fc.property(fc.string(), fc.constantFrom('READ', 'write', 'Read', 'WRITE'), fc.string(), (before, token, after) => {
      expect(containsReservedGroupToken(`${before}_${token}${after}`)).toBe(true);
    }));
  });
});
describe('groupNameKey', () => {
  it('folds accents and macrons and ignores case, so these would be given the same group', () => {
    expect(groupNameKey('Ngā Tai')).toBe(groupNameKey('Nga Tai'));
    expect(groupNameKey('Māori')).toBe(groupNameKey('MAORI'));
    expect(groupNameKey('Café  Ops')).toBe(groupNameKey('cafe ops'));
  });
  it('keeps genuinely different names apart', () => {
    expect(groupNameKey('Auckland')).not.toBe(groupNameKey('Wellington'));
    expect(groupNameKey('Station 1')).not.toBe(groupNameKey('Station 10'));
  });
  it('is idempotent and total', () => {
    fc.assert(fc.property(fc.anything(), (value) => {
      const key = groupNameKey(value);
      expect(typeof key).toBe('string');
      expect(groupNameKey(key)).toBe(key);
    }));
  });
  // The guard is only as good as its agreement with the real derivation: two team names collide in the guard exactly when
  // the group names they are given are the same (compared without case).
  it('property: two names in one organisation share a key exactly when the groups derived for them share a name', () => {
    const derive = (teamName) => deriveTeamChannelName({
      rootPrefix: 'FENZ', rootCountryCode: null, teamName, isSubTeam: true, separator: ' - ', toAsciiIdentifier
    }).authentikGroupName.toLowerCase();
    const alphabet = fc.constantFrom('a', 'A', 'e', 'é', 'ā', 'Ā', 'n', 'N', ' ', '-', '1', 'ñ', 'z');
    fc.assert(fc.property(fc.array(alphabet, { maxLength: 8 }), fc.array(alphabet, { maxLength: 8 }), (a, b) => {
      const nameA = a.join('');
      const nameB = b.join('');
      expect(derive(nameA) === derive(nameB)).toBe(groupNameKey(nameA) === groupNameKey(nameB));
    }), { numRuns: 500 });
  });
});
describe('classifyGroupReuse', () => {
  it('reuses a group nobody owns (no attributes, or none of the ownership ones)', () => {
    for (const attributes of [undefined, null, {}, { description: 'x' }, 'text', 7, [], { agencyId: null, channelId: '' }]) {
      expect(classifyGroupReuse(attributes, { agencyId: 3, channelId: 9 })).toEqual({ reuse: true, reason: 'unowned' });
    }
  });
  it('reuses a group its own team and channel hold, with numbers or numeric strings', () => {
    expect(classifyGroupReuse({ agencyId: 3, channelId: 9 }, { agencyId: 3, channelId: 9 }).reuse).toBe(true);
    expect(classifyGroupReuse({ agencyId: '3', channelId: '9' }, { agencyId: 3, channelId: 9 }).reuse).toBe(true);
  });
  it('refuses a group another team holds', () => {
    expect(classifyGroupReuse({ agencyId: 4, channelId: 9 }, { agencyId: 3, channelId: 9 })).toEqual({ reuse: false, reason: 'different-team' });
    expect(classifyGroupReuse({ agencyId: 4 }, { agencyId: 3 })).toEqual({ reuse: false, reason: 'different-team' });
    // a group that names a team and the asker does not name one is not the asker's
    expect(classifyGroupReuse({ agencyId: 4 }, {})).toEqual({ reuse: false, reason: 'different-team' });
  });
  it('refuses a group another channel of the same team holds, once the channel is known', () => {
    expect(classifyGroupReuse({ agencyId: 3, channelId: 8 }, { agencyId: 3, channelId: 9 })).toEqual({ reuse: false, reason: 'different-channel' });
  });
  it('lets the team decide while the channel row does not exist yet', () => {
    expect(classifyGroupReuse({ agencyId: 3, channelId: 8 }, { agencyId: 3 }).reuse).toBe(true);
  });
  it('property: never reuses a group held by a different team, whatever the other fields say', () => {
    fc.assert(fc.property(fc.nat(1000), fc.nat(1000), fc.option(fc.nat(1000)), fc.option(fc.nat(1000)), (held, asked, heldChannel, askedChannel) => {
      fc.pre(held !== asked);
      const verdict = classifyGroupReuse({ agencyId: held, channelId: heldChannel }, { agencyId: asked, channelId: askedChannel });
      expect(verdict.reuse).toBe(false);
    }));
  });
  it('is total and never throws', () => {
    fc.assert(fc.property(fc.anything(), fc.anything(), (attributes, expected) => {
      const verdict = classifyGroupReuse(attributes, expected);
      expect(typeof verdict.reuse).toBe('boolean');
    }));
  });
});
