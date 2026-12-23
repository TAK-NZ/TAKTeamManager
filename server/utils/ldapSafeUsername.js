'use strict';
/**
 * LDAP-safety check for a username.
 *
 * TAK Server builds the distinguished name it binds and looks groups up with
 * by substituting the username into `cn={username},ou=users,...` WITHOUT
 * escaping it (`LdapAuthenticator`), and builds a client certificate subject
 * the same way (`CertManagerApi.verifyCN`). Authentik's LDAP outpost then
 * rejects the resulting DN. A `+` is the realistic trigger: it is valid in an
 * email address (`name+tag@example.com`) but is the multi-valued-RDN
 * separator in a DN (RFC 4514), so the bind fails with LDAP error 50, the
 * group lookup returns nothing, and no client ever shows the username.
 *
 * A non-pseudonymous username is the account's email, so an email carrying
 * one of these characters cannot be used until TAK Server escapes the value.
 * This module only names the offending characters; callers decide where to
 * reject.
 *
 * Pure, no framework imports (per the repo's `server/utils/` placement rule)
 * so a property test can reach it directly.
 */

/**
 * RFC 4514 section 2.4 special characters that may not appear unescaped in an
 * attribute value: `,` `+` `"` `\` `<` `>` `;`, plus `=`, which is not
 * special in a value but is rejected too because the username is also written
 * into a certificate subject.
 */
const LDAP_UNSAFE_CHARACTERS = Object.freeze([',', '+', '"', '\\', '<', '>', ';', '=']);

/**
 * Returns the distinct characters of `username` that are not safe in an LDAP
 * distinguished name, in the order they first appear. A leading `#` is also
 * reported, because RFC 4514 reads it as the start of a hex-encoded value.
 *
 * @param {string|null|undefined} username
 * @returns {string[]} empty when the username is safe, or not a string
 */
function findLdapUnsafeCharacters(username) {
  if (typeof username !== 'string') {
    return [];
  }
  const found = [];
  for (const char of username) {
    if (LDAP_UNSAFE_CHARACTERS.includes(char) && !found.includes(char)) {
      found.push(char);
    }
  }
  if (username.startsWith('#') && !found.includes('#')) {
    found.unshift('#');
  }
  return found;
}

/**
 * The message shown to the person who must pick a different address. It names
 * the character and the reason, because the failure it prevents is silent:
 * the clients only show a generic error and none of them mention the
 * username.
 *
 * @param {string[]} characters the result of `findLdapUnsafeCharacters`
 * @returns {string}
 */
function ldapUnsafeUsernameMessage(characters) {
  const listed = characters.map((char) => `"${char}"`).join(' ');
  const noun = characters.length === 1 ? 'the character' : 'the characters';
  return `This email address contains ${noun} ${listed}, which TAK Server cannot handle in a username `
    + '(sign-in and device enrolment fail). Use an email address without it.';
}

module.exports = { LDAP_UNSAFE_CHARACTERS, findLdapUnsafeCharacters, ldapUnsafeUsernameMessage };
