/**
 * Whether the UI shows and edits a person's TAK role.
 *
 * Off for now: users set their own role in their TAK app, so the role Team
 * Manager stores is only the starting role for CloudTAK and can differ from
 * the one on the map. The stored value, the API and the Authentik sync are
 * unchanged. Set this to `true` to show the role again.
 */
export const SHOW_TAK_ROLE = false
