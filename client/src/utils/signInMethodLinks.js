// Where Authentik lets a person change their sign-in methods.
//
// The three setup flows have Authentik's default slugs, which auth-infra's blueprint keeps, and each asks the person to
// confirm with an authenticator they already have. Authentik only follows a `next` that is a path on its own host, so
// the way back here is its launch view for this app (APPLICATION_SLUG in cdk/lib/utils/constants.ts).
const BACK = `?next=${encodeURIComponent('/application/launch/team-manager/')}`

const flow = (origin, slug) => `${origin}/if/flow/${slug}/${BACK}`

export function signInMethodLinks(authentikOrigin) {
  if (!authentikOrigin) return null
  return {
    passkey: flow(authentikOrigin, 'default-authenticator-webauthn-setup'),
    totp: flow(authentikOrigin, 'default-authenticator-totp-setup'),
    recovery: flow(authentikOrigin, 'default-authenticator-static-setup'),
    manage: `${authentikOrigin}/if/user/settings/credentials`
  }
}
