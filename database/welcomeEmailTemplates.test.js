/**
 * The welcome email wording (database/welcomeEmailTemplates.js) and the migration that upgrades existing databases to it
 * (1791100000000_welcome-email-first-sign-in-steps.cjs).
 *
 * The EARLIER bodies below are written out in full on purpose, not read from the module: the upgrade is judged against
 * what was really seeded before, never against the code under test. They are the bodies of database/init.js (approval)
 * and 1790900000001_add-mfa-reset-email-template.cjs (mfa_reset) as they stood before this change.
 */
const t = require('./welcomeEmailTemplates');
const migration = require('./migrations/1791100000000_welcome-email-first-sign-in-steps.cjs');
const { wrapInBrandedTemplate } = require('../server/templates/emailBase');

const BOX_HEAD =
  '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 16px 0;"><tr><td style="background-color: #f0f7ff; border-radius: 8px; border-left: 4px solid #348eda; padding: 16px 20px;"><b>Team:</b> {{team_path}}<br><b>Username:</b> <a href="#" style="color: #212124; text-decoration: none; cursor: default; pointer-events: none;">{{username}}</a><br><b>TAK Callsign:</b> ';
const EARLIER_APPROVED = [
  'Hi {{first_name}},',
  'Your request for an account has been approved.',
  `${BOX_HEAD}<code>{{callsign}}</code></td></tr></table>`,
  'Get started: <a href="{{password_reset_url}}">Set up your sign-in</a>. The link works once and for 24 hours; if it has expired, ask your team administrator for a new one.',
  'Login at: {{login_url}}',
  'If you have questions, contact your team administrator.'
].join('\n\n');
const EARLIER_MFA_RESET = [
  'Hi {{first_name}},',
  'An administrator has reset the sign-in methods on your TAK.NZ account ({{username}}) at your request. Your password, your passkeys, authenticator apps and recovery codes have been removed, and you have been signed out everywhere.',
  'Set up your sign-in again: <a href="{{password_reset_url}}">Set up your sign-in</a>. The link works once and for 24 hours; if it has expired, ask your team administrator for a new one.',
  'If you did not ask for this, contact your team administrator straight away.',
  'Login at: {{login_url}}'
].join('\n\n');

const variablesIn = (body) => [...new Set([...body.matchAll(/{{(\w+)}}/g)].map((m) => m[1]))].sort();
const at = (body, text) => body.indexOf(text);

describe('access_request_approved (a new account, with an activation link)', () => {
  const body = t.APPROVED_BODY;

  it('explains the four steps, in the order the activation flow makes the person do them', () => {
    const positions = ['1. Choose a password.', '2. Add a second step.', '3. Save your recovery codes.', '4. Sign in.'].map((s) => at(body, s));
    positions.forEach((p, i) => expect(p).toBeGreaterThan(-1));
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('puts the one-time link AFTER the steps and tells the person to open it only when ready', () => {
    const link = at(body, '{{password_reset_url}}');
    expect(body.split('{{password_reset_url}}')).toHaveLength(2); // exactly one link
    expect(link).toBeGreaterThan(at(body, '4. Sign in.'));
    expect(body).toContain('open the link only when you are ready: it works once');
    expect(body).toContain('The link works once and for 24 hours.');
    expect(body).toMatch(/interrupted part way, ask your team administrator for a new one/);
  });

  it('states the real password rule: 16 characters, and NO rules on the kind of characters', () => {
    // Mirrors auth-infra's tak-password-policy (length_min 16, amount_* all 0, zxcvbn). If that changes, change this.
    expect(body).toContain('At least 16 characters.');
    expect(body).toMatch(/no need for capitals, numbers or symbols/);
    expect(body).toMatch(/Very common or easily guessed passwords are not accepted/);
    // and does not claim rules the policy does not have
    expect(body).not.toMatch(/at least 12|special character|must (?:contain|include)|last (?:four|\d+) passwords|most recent/i);
  });

  it('names the second step as a passkey or an authenticator app, and the ten recovery codes', () => {
    expect(body).toMatch(/passkey \(it uses your fingerprint, face or device PIN\) or an authenticator app/);
    expect(body).toMatch(/ten one-time codes/);
    expect(body).toMatch(/password manager/);
  });

  it('says how long it takes without promising a number it has not measured', () => {
    expect(body).toContain('takes a few minutes');
    expect(body).not.toMatch(/\b\d+ minutes?\b/);
  });

  it('carries the sign-in page as a row of the blue box, as a link, and no loose "Login at:" line', () => {
    const boxEnd = at(body, '</table>');
    const row = at(body, '<b>Sign-in page:</b> <a href="{{login_url}}"');
    expect(row).toBeGreaterThan(at(body, '<b>TAK Callsign:</b>'));
    expect(row).toBeLessThan(boxEnd);
    expect(body).not.toContain('Login at:');
    expect(body.split('{{login_url}}')).toHaveLength(3); // the link target and its text, nothing else
  });

  it('keeps the greeting, the account box and the closing line', () => {
    expect(body.startsWith('Hi {{first_name}},\n\nYour request for an account has been approved.')).toBe(true);
    for (const v of ['{{team_path}}', '{{username}}', '{{callsign}}']) expect(body).toContain(v);
    expect(body.endsWith('If you have questions, contact your team administrator.')).toBe(true);
  });

  it('uses only variables EmailService.sendApprovalEmail supplies, and leaves no placeholder behind once they are', () => {
    const supplied = ['first_name', 'team_path', 'username', 'callsign', 'password_reset_url', 'login_url'];
    expect(variablesIn(body).every((v) => supplied.includes(v))).toBe(true);
    let filled = body;
    for (const v of supplied) filled = filled.replace(new RegExp(`{{${v}}}`, 'g'), `<${v}>`);
    expect(filled).not.toMatch(/{{/);
  });

  it('survives the real email wrapper: every step is its own paragraph, inside the 448px column', () => {
    const html = wrapInBrandedTemplate(body.split('\n\n').map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join(''));
    for (const n of ['1.', '2.', '3.', '4.']) expect(html).toMatch(new RegExp(`<p><b>${n.replace('.', '\\.')} `));
    expect(html).toContain('max-width: 448px');
  });
});

describe('access_request_approved_existing_account (a person who already has an account)', () => {
  const body = t.APPROVED_EXISTING_BODY;

  it('says to sign in as usual, with no setup steps, no activation link and no 24-hour text', () => {
    expect(body).toContain('You already have a TAK.NZ account, so sign in as usual with your password and your passkey or authenticator app.');
    expect(body).not.toContain('{{password_reset_url}}');
    expect(body).not.toMatch(/Before you start|1\. Choose a password|24 hours|link works once/);
  });

  it('has the same account box, including the sign-in page row, and no loose "Login at:" line', () => {
    expect(body).toContain('<b>Sign-in page:</b> <a href="{{login_url}}"');
    expect(body).not.toContain('Login at:');
    expect(body.startsWith('Hi {{first_name}},\n\nYour request for an account has been approved.')).toBe(true);
  });

  it('uses only variables sendApprovalEmail supplies', () => {
    expect(variablesIn(body).every((v) => ['first_name', 'team_path', 'username', 'callsign', 'login_url'].includes(v))).toBe(true);
  });
});

describe('mfa_reset (setting up the sign-in again)', () => {
  const body = t.MFA_RESET_BODY;

  it('has the same four steps in the same order, worded for a new password and new recovery codes', () => {
    const positions = ['1. Choose a new password.', '2. Add a second step.', '3. Save your new recovery codes.', '4. Sign in.'].map((s) => at(body, s));
    positions.forEach((p) => expect(p).toBeGreaterThan(-1));
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(body).toContain('At least 16 characters.');
  });

  it('puts the one-time link after the steps, then the "did not ask for this" line last', () => {
    expect(body.split('{{password_reset_url}}')).toHaveLength(2);
    expect(at(body, '{{password_reset_url}}')).toBeGreaterThan(at(body, '4. Sign in.'));
    expect(body.endsWith('If you did not ask for this, contact your team administrator straight away.')).toBe(true);
    expect(body).toContain('open the link only when you are ready: it works once');
  });

  it('gives the sign-in page as a link inside step 4, where it is used, with no loose "Login at:" line', () => {
    const step4 = body.slice(at(body, '<b>4. Sign in.</b>'), at(body, 'When you are ready'));
    expect(step4).toContain('<a href="{{login_url}}">login page</a>');
    expect(body).not.toContain('Login at:');
  });

  it('still says what the reset removed and that the person was signed out everywhere', () => {
    expect(body).toMatch(/Your password, your passkeys, authenticator apps and recovery codes have been removed, and you have been signed out everywhere/);
    expect(variablesIn(body)).toEqual(['first_name', 'login_url', 'password_reset_url', 'username']);
  });
});

describe('upgrading an earlier approval body', () => {
  it('turns exactly what was seeded before into the new seed, so a new and an existing database agree', () => {
    expect(t.upgradeApprovedBody(EARLIER_APPROVED)).toBe(t.APPROVED_BODY);
  });

  it('is idempotent, and downgrade is its exact inverse', () => {
    expect(t.upgradeApprovedBody(t.APPROVED_BODY)).toBe(t.APPROVED_BODY);
    expect(t.downgradeApprovedBody(t.APPROVED_BODY)).toBe(EARLIER_APPROVED);
    expect(t.downgradeApprovedBody(EARLIER_APPROVED)).toBe(EARLIER_APPROVED);
  });

  it('leaves an administrator\'s edited paragraph alone, but still adds the box row and drops the loose line', () => {
    const edited = EARLIER_APPROVED.replace('ask your team administrator for a new one.', 'ring Sam on 021 000 000 for a new one.');
    const result = t.upgradeApprovedBody(edited);
    expect(result).toContain('ring Sam on 021 000 000');
    expect(result).not.toContain('Before you start');
    expect(result).toContain('<b>Sign-in page:</b>');
    expect(result).not.toContain('Login at:');
  });

  it('keeps the loose "Login at:" line when the box was edited, so the email never loses its sign-in address', () => {
    const edited = EARLIER_APPROVED.replace('<code>{{callsign}}</code></td>', '<code>{{callsign}}</code> (assigned)</td>');
    const result = t.upgradeApprovedBody(edited);
    expect(result).toContain('Login at: {{login_url}}');
    expect(result).not.toContain('Sign-in page:');
    expect(result).toContain('Before you start'); // the paragraph was untouched, so the steps still apply
  });

  it('leaves a body that matches nothing exactly as it was', () => {
    for (const body of ['', 'Hi', 'A completely rewritten approval email with {{first_name}} only.']) {
      expect(t.upgradeApprovedBody(body)).toBe(body);
      expect(t.downgradeApprovedBody(body)).toBe(body);
    }
  });
});

describe('upgrading an earlier mfa_reset body', () => {
  it('replaces the body only where it is still exactly what was seeded, and is reversible', () => {
    expect(t.upgradeMfaResetBody(EARLIER_MFA_RESET)).toBe(t.MFA_RESET_BODY);
    expect(t.upgradeMfaResetBody(`${EARLIER_MFA_RESET}\n`)).toBe(t.MFA_RESET_BODY); // a trailing newline is not an edit
    expect(t.downgradeMfaResetBody(t.MFA_RESET_BODY)).toBe(EARLIER_MFA_RESET);
    expect(t.upgradeMfaResetBody(t.MFA_RESET_BODY)).toBe(t.MFA_RESET_BODY);
  });

  it('leaves an edited body alone', () => {
    const edited = `${EARLIER_MFA_RESET}\n\nPS from the admin`;
    expect(t.upgradeMfaResetBody(edited)).toBe(edited);
    expect(t.downgradeMfaResetBody(edited)).toBe(edited);
  });
});

describe('the migration', () => {
  const makePgm = (rows) => {
    const calls = [];
    return {
      calls,
      db: {
        select: jest.fn(async (sql, params) => {
          calls.push(['select', sql, params]);
          return rows[params[0]] || [];
        }),
        query: jest.fn(async (sql, params) => {
          calls.push(['query', sql, params]);
          return { rows: [] };
        })
      }
    };
  };
  const updates = (pgm) => pgm.calls.filter(([kind, sql]) => kind === 'query' && /UPDATE email_templates/.test(sql));

  it('up: rewrites the approval and mfa_reset bodies, scoped by template_key, and adds the existing-account template', async () => {
    const pgm = makePgm({
      access_request_approved: [{ body_template: EARLIER_APPROVED }],
      mfa_reset: [{ body_template: EARLIER_MFA_RESET }]
    });
    await migration.up(pgm);
    const written = Object.fromEntries(updates(pgm).map(([, , params]) => [params[0], params[1]]));
    expect(written).toEqual({ access_request_approved: t.APPROVED_BODY, mfa_reset: t.MFA_RESET_BODY });
    const insert = pgm.calls.find(([kind, sql]) => kind === 'query' && /INSERT INTO email_templates/.test(sql));
    expect(insert[1]).toMatch(/ON CONFLICT \(template_key\) DO NOTHING/);
    expect(insert[2][0]).toBe('access_request_approved_existing_account');
    expect(insert[2][2]).toBe(t.APPROVED_EXISTING_BODY);
  });

  it('up: writes nothing for a body it has no change for (an edited or already-upgraded template)', async () => {
    const pgm = makePgm({
      access_request_approved: [{ body_template: t.APPROVED_BODY }],
      mfa_reset: [{ body_template: `${EARLIER_MFA_RESET}\n\nPS` }]
    });
    await migration.up(pgm);
    expect(updates(pgm)).toHaveLength(0);
  });

  it('up: copes with a database that has no such template rows at all', async () => {
    const pgm = makePgm({});
    await expect(migration.up(pgm)).resolves.not.toThrow();
    expect(updates(pgm)).toHaveLength(0);
  });

  it('down: puts the earlier bodies back and removes the new template', async () => {
    const pgm = makePgm({
      access_request_approved: [{ body_template: t.APPROVED_BODY }],
      mfa_reset: [{ body_template: t.MFA_RESET_BODY }]
    });
    await migration.down(pgm);
    const written = Object.fromEntries(updates(pgm).map(([, , params]) => [params[0], params[1]]));
    expect(written).toEqual({ access_request_approved: EARLIER_APPROVED, mfa_reset: EARLIER_MFA_RESET });
    const del = pgm.calls.find(([kind, sql]) => kind === 'query' && /DELETE FROM email_templates/.test(sql));
    expect(del[1]).toContain("'access_request_approved_existing_account'");
  });

  it('never interpolates a template body into SQL: every body travels as a bound parameter', async () => {
    const pgm = makePgm({ access_request_approved: [{ body_template: EARLIER_APPROVED }], mfa_reset: [{ body_template: EARLIER_MFA_RESET }] });
    await migration.up(pgm);
    for (const [, sql] of pgm.calls) {
      expect(sql).not.toContain('{{');
      expect(sql).not.toContain('<table');
    }
  });
});
