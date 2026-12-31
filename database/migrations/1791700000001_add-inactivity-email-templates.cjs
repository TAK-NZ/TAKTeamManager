/**
 * Add the two inactive-account emails: the reminder to the person, and the notice to their team admins.
 *
 * Inserted with ON CONFLICT DO NOTHING, so a body an administrator has edited is never overwritten.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    INSERT INTO email_templates (template_key, subject_template, body_template, description)
    VALUES (
      'inactivity_reminder',
      'Sign in to keep your TAK.NZ account',
      $tpl$Hi {{first_name}},

Your TAK.NZ account ({{username}}) has not been used for a long time. It will be suspended on {{suspend_date}} unless you use it before then.

To keep it, <a href="{{sign_in_url}}">sign in to TAK Team Manager</a>, or connect one of your TAK devices.

If you no longer need the account, you do not need to do anything.$tpl$,
      'Sent before an account that has not been used for a long time is suspended.'
    ),
    (
      'inactivity_admin_notice',
      'TAK.NZ accounts in your team are due to be suspended',
      $tpl$Hi {{first_name}},

These accounts in teams you administer have not been used for a long time and will be suspended unless they are used first:

{{account_list}}

Each person has been emailed. If one of them still needs their account, ask them to sign in. A suspended account can be unsuspended in TAK Team Manager, and its devices then need to be enrolled again.$tpl$,
      'Sent to team admins with the second reminder to a person in their team who is due to be suspended for inactivity.'
    )
    ON CONFLICT (template_key) DO NOTHING;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DELETE FROM email_templates WHERE template_key IN ('inactivity_reminder', 'inactivity_admin_notice');`);
};
