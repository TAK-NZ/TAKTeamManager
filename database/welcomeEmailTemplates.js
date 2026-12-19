'use strict';
/**
 * The wording of the welcome emails that explain what a person will do after opening their activation link, in one
 * place so the seed (`database/init.js`), the migration that upgrades existing databases
 * (`1791100000000_welcome-email-first-sign-in-steps.cjs`) and the tests all use the same strings.
 *
 * What the steps say mirrors what auth-infra's activation flow (`tak-recovery-flow` in its `tak-flows.yaml`) makes a
 * person do, in this order: a password, then a passkey or authenticator app, then recovery codes, then back to the
 * login page. The password rule is auth-infra's `tak-password-policy`: AT LEAST 16 CHARACTERS and no rules on the kind
 * of characters, plus a local strength check that refuses common or predictable passwords. If auth-infra changes the
 * length or the flow, change the text here too: the email lives in the database, so no test can notice the drift.
 *
 * Template bodies are turned into HTML by `EmailService.sendEmail`: a blank line starts a paragraph and a single
 * newline becomes a line break. Inline HTML (`<b>`, `<a>`, the info box table) is passed through.
 */

/** The blue info box of the approval email, up to the callsign value. The same in every version. */
const BOX_START =
  '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 16px 0;"><tr><td style="background-color: #f0f7ff; border-radius: 8px; border-left: 4px solid #348eda; padding: 16px 20px;"><b>Team:</b> {{team_path}}<br><b>Username:</b> <a href="#" style="color: #212124; text-decoration: none; cursor: default; pointer-events: none;">{{username}}</a><br><b>TAK Callsign:</b> ';

/** The end of the box in every earlier version: the callsign, and nothing after it. */
const OLD_BOX_END = '<code>{{callsign}}</code></td></tr></table>';
/** The same box with the sign-in page as a fourth row: the address people come back to the email to find. */
const NEW_BOX_END =
  '<code>{{callsign}}</code><br><b>Sign-in page:</b> <a href="{{login_url}}" style="color: #348eda;">{{login_url}}</a></td></tr></table>';

/** The line that used to give the sign-in page, loose at the end of the body. Removed once the box carries it. */
const OLD_LOGIN_LINE = '\n\nLogin at: {{login_url}}';

/** The paragraph the approval email had in place of the steps. */
const OLD_GET_STARTED =
  'Get started: <a href="{{password_reset_url}}">Set up your sign-in</a>. The link works once and for 24 hours; if it has expired, ask your team administrator for a new one.';

/** Said once, before the steps: the link is used up when opened, so the person should be ready. */
const BEFORE_YOU_START =
  '<b>Before you start</b>\nSetting up your sign-in takes a few minutes. Have your phone with you, and open the link only when you are ready: it works once.';

/** The four steps, as they happen in the activation flow. */
const STEPS = [
  '<b>1. Choose a password.</b> At least 16 characters. A sentence or a few unrelated words works well, and there is no need for capitals, numbers or symbols. Very common or easily guessed passwords are not accepted.',
  '<b>2. Add a second step.</b> Choose a passkey (it uses your fingerprint, face or device PIN) or an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or Authy.',
  '<b>3. Save your recovery codes.</b> You are shown ten one-time codes. Keep them somewhere safe, such as a password manager. They let you sign in if you lose your phone.',
  '<b>4. Sign in.</b> You then go to the login page and sign in with your password and your passkey or authenticator app.'
].join('\n\n');

/** The link comes LAST, after the steps. */
const WHEN_YOU_ARE_READY =
  'When you are ready: <a href="{{password_reset_url}}">Set up your sign-in</a>. The link works once and for 24 hours. If it has expired, or you were interrupted part way, ask your team administrator for a new one.';

/** What replaces {@link OLD_GET_STARTED}: before-you-start, the steps, then the link. */
const NEW_GET_STARTED = [BEFORE_YOU_START, STEPS, WHEN_YOU_ARE_READY].join('\n\n');

/**
 * Seed body of `access_request_approved`: a new account, with an activation link.
 * Identical to what {@link upgradeApprovedBody} makes of the earlier body.
 */
const APPROVED_BODY = `Hi {{first_name}},

Your request for an account has been approved.

${BOX_START}${NEW_BOX_END}

${NEW_GET_STARTED}

If you have questions, contact your team administrator.`;

/**
 * Body of `access_request_approved_existing_account`: a person who already has an account and was approved for
 * another team. No activation link is made for them, so there are no steps and no 24-hour text.
 */
const APPROVED_EXISTING_BODY = `Hi {{first_name}},

Your request for an account has been approved.

${BOX_START}${NEW_BOX_END}

You already have a TAK.NZ account, so sign in as usual with your password and your passkey or authenticator app.

If you have questions, contact your team administrator.`;

/** `mfa_reset` as seeded by `1790900000001_add-mfa-reset-email-template.cjs`. */
const OLD_MFA_RESET_BODY = [
  'Hi {{first_name}},',
  'An administrator has reset the sign-in methods on your TAK.NZ account ({{username}}) at your request. Your password, your passkeys, authenticator apps and recovery codes have been removed, and you have been signed out everywhere.',
  'Set up your sign-in again: <a href="{{password_reset_url}}">Set up your sign-in</a>. The link works once and for 24 hours; if it has expired, ask your team administrator for a new one.',
  'If you did not ask for this, contact your team administrator straight away.',
  'Login at: {{login_url}}'
].join('\n\n');

/**
 * Body of `mfa_reset`: the same steps, for someone setting up their sign-in again. The sign-in page is a link inside
 * step 4, where it is used, since this email has no info box.
 */
const MFA_RESET_BODY = `Hi {{first_name}},

An administrator has reset the sign-in methods on your TAK.NZ account ({{username}}) at your request. Your password, your passkeys, authenticator apps and recovery codes have been removed, and you have been signed out everywhere.

<b>Before you start</b>
Setting up your sign-in again takes a few minutes. Have your phone with you, and open the link only when you are ready: it works once.

<b>1. Choose a new password.</b> At least 16 characters. A sentence or a few unrelated words works well, and there is no need for capitals, numbers or symbols. Very common or easily guessed passwords are not accepted.

<b>2. Add a second step.</b> Choose a passkey (it uses your fingerprint, face or device PIN) or an authenticator app on your phone, such as Google Authenticator, Microsoft Authenticator or Authy.

<b>3. Save your new recovery codes.</b> You are shown ten one-time codes. Keep them somewhere safe, such as a password manager. They let you sign in if you lose your phone.

<b>4. Sign in.</b> You then go to the <a href="{{login_url}}">login page</a> and sign in with your new password and your passkey or authenticator app.

When you are ready: <a href="{{password_reset_url}}">Set up your sign-in</a>. The link works once and for 24 hours. If it has expired, or you were interrupted part way, ask your team administrator for a new one.

If you did not ask for this, contact your team administrator straight away.`;

/**
 * Upgrade an `access_request_approved` body that has the earlier wording. Each change applies only where its exact
 * earlier text is present, so a body an administrator has edited keeps its edits, and the function is idempotent.
 *
 * The loose "Login at:" line is removed ONLY together with the box row that now carries the address (applied now or
 * already there), so an edited box can never leave the email with no sign-in address at all.
 *
 * @param {string} body
 * @returns {string}
 */
function upgradeApprovedBody(body) {
  let result = body;
  if (result.includes(OLD_BOX_END)) {
    result = result.replace(OLD_BOX_END, NEW_BOX_END);
  }
  if (result.includes(NEW_BOX_END)) {
    result = result.replace(OLD_LOGIN_LINE, '');
  }
  if (result.includes(OLD_GET_STARTED)) {
    result = result.replace(OLD_GET_STARTED, NEW_GET_STARTED);
  }
  return result;
}

/** The inverse of {@link upgradeApprovedBody}, for the migration's `down`. */
function downgradeApprovedBody(body) {
  let result = body;
  if (result.includes(NEW_GET_STARTED)) {
    result = result.replace(NEW_GET_STARTED, OLD_GET_STARTED);
  }
  if (result.includes(NEW_BOX_END)) {
    result = result.replace(NEW_BOX_END, OLD_BOX_END);
    // Back where it was: after the paragraph that follows the box, before the closing line
    const closing = '\n\nIf you have questions, contact your team administrator.';
    if (result.includes(closing) && !result.includes('Login at: {{login_url}}')) {
      result = result.replace(closing, `${OLD_LOGIN_LINE}${closing}`);
    }
  }
  return result;
}

/** Upgrade `mfa_reset` only where it is still exactly the body that was seeded. */
function upgradeMfaResetBody(body) {
  return body.trim() === OLD_MFA_RESET_BODY ? MFA_RESET_BODY : body;
}

/** The inverse of {@link upgradeMfaResetBody}. */
function downgradeMfaResetBody(body) {
  return body.trim() === MFA_RESET_BODY ? OLD_MFA_RESET_BODY : body;
}

module.exports = {
  APPROVED_BODY,
  APPROVED_EXISTING_BODY,
  MFA_RESET_BODY,
  OLD_MFA_RESET_BODY,
  OLD_GET_STARTED,
  NEW_GET_STARTED,
  BOX_START,
  OLD_BOX_END,
  NEW_BOX_END,
  OLD_LOGIN_LINE,
  upgradeApprovedBody,
  downgradeApprovedBody,
  upgradeMfaResetBody,
  downgradeMfaResetBody
};
