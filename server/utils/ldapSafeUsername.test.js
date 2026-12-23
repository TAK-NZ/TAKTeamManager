const fc = require('fast-check');
const {
  LDAP_UNSAFE_CHARACTERS,
  findLdapUnsafeCharacters,
  ldapUnsafeUsernameMessage
} = require('./ldapSafeUsername');

describe('findLdapUnsafeCharacters', () => {
  it('accepts an ordinary email address', () => {
    expect(findLdapUnsafeCharacters('first.last-o_brien@example.co.nz')).toEqual([]);
  });

  it('reports the "+" of a plus-tagged address (the reported case)', () => {
    expect(findLdapUnsafeCharacters('name+tag@example.com')).toEqual(['+']);
  });

  it.each(LDAP_UNSAFE_CHARACTERS)('reports %s', (char) => {
    expect(findLdapUnsafeCharacters(`a${char}b@example.com`)).toEqual([char]);
  });

  it('reports each character once, in order of first appearance', () => {
    expect(findLdapUnsafeCharacters('a=b+c+d=e@example.com')).toEqual(['=', '+']);
  });

  it('reports a leading "#" but not an inner one', () => {
    expect(findLdapUnsafeCharacters('#a@example.com')).toEqual(['#']);
    expect(findLdapUnsafeCharacters('a#b@example.com')).toEqual([]);
  });

  it.each([undefined, null, 42, {}, []])('returns [] for a non-string (%p)', (value) => {
    expect(findLdapUnsafeCharacters(value)).toEqual([]);
  });

  it('is empty exactly when the string holds none of the unsafe characters and does not start with "#"', () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        const expectedSafe = !LDAP_UNSAFE_CHARACTERS.some((c) => value.includes(c)) && !value.startsWith('#');
        expect(findLdapUnsafeCharacters(value).length === 0).toBe(expectedSafe);
      })
    );
  });
});

describe('ldapUnsafeUsernameMessage', () => {
  it('names the character and the consequence', () => {
    const message = ldapUnsafeUsernameMessage(['+']);
    expect(message).toContain('the character "+"');
    expect(message).toContain('TAK Server');
    expect(message).toContain('Use an email address without it.');
  });

  it('uses the plural for several characters', () => {
    expect(ldapUnsafeUsernameMessage(['+', '='])).toContain('the characters "+" "="');
  });
});
