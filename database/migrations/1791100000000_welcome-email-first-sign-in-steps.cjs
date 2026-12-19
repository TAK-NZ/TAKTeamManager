/**
 * Tell a new person what to expect when they open their activation link, in the welcome emails.
 *
 * The approval email said only "Get started: Set up your sign-in", with nothing about the screens that follow: a
 * password of at least 16 characters, a passkey or an authenticator app, recovery codes, then a sign-in with both. The
 * email now says so, in the order the activation flow does it, with the steps BEFORE the one-time link (the link is used
 * up when it is first opened, so the person should be ready for it), and with the sign-in page as a row of the blue info
 * box instead of a loose "Login at:" line.
 *
 *   - access_request_approved: the paragraph "Get started: ..." becomes before-you-start, the four steps and the link;
 *     the box gets its "Sign-in page" row; the loose "Login at:" line goes. Each change applies only where its exact
 *     earlier text is present, so a body an administrator has edited keeps its edits (the "Login at:" line is removed
 *     only together with the box row that replaces it, so the email never ends up with no sign-in address).
 *   - access_request_approved_existing_account (new): sent when a person who already has an account is approved for
 *     another team. No activation link is made for them, so it has no steps and no 24-hour text.
 *   - mfa_reset: the same steps, for someone setting up their sign-in again. Replaced only where it is still exactly
 *     the body that was seeded.
 *
 * The wording is in database/welcomeEmailTemplates.js, shared with the seed in database/init.js (which seeds with ON
 * CONFLICT DO NOTHING, so a new database gets the new bodies and an existing one gets them here). The text states the
 * password rule of auth-infra's `tak-password-policy` (16 characters); change both together.
 *
 * Scoped by `template_key`. `up` is idempotent. `down` puts the earlier wording back where it can, and removes the new
 * template.
 */
const {
  APPROVED_EXISTING_BODY,
  upgradeApprovedBody,
  downgradeApprovedBody,
  upgradeMfaResetBody,
  downgradeMfaResetBody
} = require('../welcomeEmailTemplates');

exports.shorthands = undefined;

async function rewrite(pgm, templateKey, transform) {
  const rows = await pgm.db.select('SELECT body_template FROM email_templates WHERE template_key = $1', [templateKey]);
  for (const row of rows) {
    const next = transform(row.body_template);
    if (next !== row.body_template) {
      await pgm.db.query('UPDATE email_templates SET body_template = $2 WHERE template_key = $1', [templateKey, next]);
    }
  }
}

exports.up = async (pgm) => {
  await rewrite(pgm, 'access_request_approved', upgradeApprovedBody);
  await rewrite(pgm, 'mfa_reset', upgradeMfaResetBody);
  await pgm.db.query(
    `INSERT INTO email_templates (template_key, subject_template, body_template, description)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (template_key) DO NOTHING`,
    [
      'access_request_approved_existing_account',
      'Your TAK Team Manager access request has been approved',
      APPROVED_EXISTING_BODY,
      'Sent when a person who already has an account is approved for another team. No activation link is made for them.'
    ]
  );
};

exports.down = async (pgm) => {
  await rewrite(pgm, 'access_request_approved', downgradeApprovedBody);
  await rewrite(pgm, 'mfa_reset', downgradeMfaResetBody);
  await pgm.db.query(`DELETE FROM email_templates WHERE template_key = 'access_request_approved_existing_account'`);
};
