const fc = require('fast-check');
const {
  CLIENT_FAMILIES,
  ALL_FAMILIES,
  isCoarseFamily,
  familyFromClientUid,
  familyFromPlatform,
  classifyClientFamily,
  rememberUnrecognisedPlatform,
  resetUnrecognisedPlatforms
} = require('./clientFamily');
// Real Client_Uid shapes, the same samples clientType.js documents
const ANDROID_UID = 'ANDROID-63040a40563b5fab';
const IOS_UID = 'CE17C84D-9700-4080-BA5A-44AF51809453';
const WINDOWS_UID = 'S-1-5-21-2281966494-490247268-205662872-1002';
const V1_UID = '64b4fc4e-e60a-11f1-9cdb-00155d7f9f54';
const CLOUDTAK_UID = 'chris@example.test (Web)';
describe('familyFromPlatform', () => {
  it.each([
    ['ATAK-CIV', CLIENT_FAMILIES.ATAK],
    ['ATAK-MIL', CLIENT_FAMILIES.ATAK],
    ['atak-civ', CLIENT_FAMILIES.ATAK],
    ['  ATAK-CIV  ', CLIENT_FAMILIES.ATAK],
    ['TAKX-CIV', CLIENT_FAMILIES.TAKX],
    ['WinTAK-CIV', CLIENT_FAMILIES.WINTAK],
    ['iTAK', CLIENT_FAMILIES.ITAK],
    ['TAK Aware', CLIENT_FAMILIES.TAK_AWARE],
    ['ATAK-CloudTAK', CLIENT_FAMILIES.CLOUDTAK]
  ])('%p is %p', (platform, family) => {
    expect(familyFromPlatform(platform)).toBe(family);
  });
  it('puts CloudTAK ahead of ATAK, because CloudTAK reports ATAK-CloudTAK', () => {
    expect(familyFromPlatform('ATAK-CloudTAK')).toBe(CLIENT_FAMILIES.CLOUDTAK);
    expect(familyFromPlatform('atak-cloudtak')).toBe(CLIENT_FAMILIES.CLOUDTAK);
  });
  it.each([undefined, null, '', '   ', 'unknown', 'UNKNOWN', 'SomethingElse', 7, {}, []])('%p is not recognised', (value) => {
    expect(familyFromPlatform(value)).toBeNull();
  });
});
describe('familyFromClientUid', () => {
  it.each([
    [ANDROID_UID, CLIENT_FAMILIES.UID_ANDROID],
    [IOS_UID, CLIENT_FAMILIES.UID_IOS],
    [WINDOWS_UID, CLIENT_FAMILIES.UID_WINDOWS],
    [CLOUDTAK_UID, CLIENT_FAMILIES.CLOUDTAK],
    ['ANDROID-CloudTAK-chris@example.test', CLIENT_FAMILIES.CLOUDTAK],
    [V1_UID, CLIENT_FAMILIES.OTHER],
    ['', CLIENT_FAMILIES.OTHER],
    [null, CLIENT_FAMILIES.OTHER]
  ])('%p is %p', (uid, family) => {
    expect(familyFromClientUid(uid)).toBe(family);
  });
});
describe('classifyClientFamily', () => {
  it('prefers the platform string over the Client_Uid shape', () => {
    expect(classifyClientFamily({ takClient: 'ATAK-CIV', clientUid: ANDROID_UID })).toBe(CLIENT_FAMILIES.ATAK);
    // TAKX reports a v1 UUID, which the uid alone calls unknown
    expect(classifyClientFamily({ takClient: 'TAKX-CIV', clientUid: V1_UID })).toBe(CLIENT_FAMILIES.TAKX);
  });
  it('falls back to the Client_Uid shape when the platform string says nothing', () => {
    expect(classifyClientFamily({ takClient: 'unknown', clientUid: ANDROID_UID })).toBe(CLIENT_FAMILIES.UID_ANDROID);
    expect(classifyClientFamily({ takClient: '', clientUid: IOS_UID })).toBe(CLIENT_FAMILIES.UID_IOS);
    expect(classifyClientFamily({ clientUid: WINDOWS_UID })).toBe(CLIENT_FAMILIES.UID_WINDOWS);
    expect(classifyClientFamily({ takClient: 'SomethingNew', clientUid: ANDROID_UID })).toBe(CLIENT_FAMILIES.UID_ANDROID);
  });
  it('gives other when neither source says anything', () => {
    expect(classifyClientFamily({})).toBe(CLIENT_FAMILIES.OTHER);
    expect(classifyClientFamily({ takClient: 'unknown', clientUid: V1_UID })).toBe(CLIENT_FAMILIES.OTHER);
  });
  it('is total: any input gives a known family and never throws', () => {
    fc.assert(fc.property(fc.anything(), fc.anything(), (takClient, clientUid) => {
      expect(ALL_FAMILIES).toContain(classifyClientFamily({ takClient, clientUid }));
    }));
    expect(ALL_FAMILIES).toContain(classifyClientFamily());
    expect(ALL_FAMILIES).toContain(classifyClientFamily(null));
    expect(ALL_FAMILIES).toContain(classifyClientFamily('text'));
  });
});
describe('isCoarseFamily', () => {
  it('is true for the uid-shape families and other, false for the exact ones', () => {
    expect(ALL_FAMILIES.filter(isCoarseFamily).sort()).toEqual(['other', 'uid_android', 'uid_ios', 'uid_windows']);
  });
});
describe('rememberUnrecognisedPlatform', () => {
  beforeEach(() => resetUnrecognisedPlatforms());
  it('returns a new unrecognised value once, then null', () => {
    expect(rememberUnrecognisedPlatform('SomethingNew')).toBe('SomethingNew');
    expect(rememberUnrecognisedPlatform('SomethingNew')).toBeNull();
  });
  it('ignores empty, unknown, non-string and recognised values', () => {
    for (const v of [undefined, null, '', ' ', 'unknown', 5, 'ATAK-CIV', 'iTAK']) {
      expect(rememberUnrecognisedPlatform(v)).toBeNull();
    }
  });
  it('shortens a long value and stops remembering at the cap', () => {
    expect(rememberUnrecognisedPlatform('x'.repeat(200))).toHaveLength(64);
    for (let i = 0; i < 100; i += 1) rememberUnrecognisedPlatform(`custom-${i}`);
    expect(rememberUnrecognisedPlatform('one-more')).toBeNull();
  });
});
