/**
 * End-date reminders for temporary deployments: which reminder was last sent, and the email.
 * `reminded_days` is cleared whenever the end date changes. Inserted with ON CONFLICT DO NOTHING, so a body an
 * administrator has edited is never overwritten.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE deployments ADD COLUMN reminded_days integer;

    INSERT INTO email_templates (template_key, subject_template, body_template, description)
    VALUES (
      'deployment_end_reminder',
      '{{deployment_name}} ends on {{end_date}}',
      $tpl$Hi {{first_name}},

{{deployment_name}} ends on {{end_date}}. After that day everyone on it is removed from the channel.

If the deployment is continuing, <a href="{{deployment_url}}">extend the end date</a>. If it is over, you do not need to do anything.$tpl$,
      'Sent to the admins of the owning organisation before a temporary deployment ends.'
    )
    ON CONFLICT (template_key) DO NOTHING;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE deployments DROP COLUMN IF EXISTS reminded_days;
    DELETE FROM email_templates WHERE template_key = 'deployment_end_reminder';
  `);
};
