/**
 * The yearly review of standing channels: when each organisation was last asked, and the email.
 * Inserted with ON CONFLICT DO NOTHING, so a body an administrator has edited is never overwritten.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE deployment_organisations ADD COLUMN review_sent_at timestamp with time zone;

    INSERT INTO email_templates (template_key, subject_template, body_template, description)
    VALUES (
      'deployment_yearly_review',
      'Who still needs {{deployment_name}}?',
      $tpl$Hi {{first_name}},

These people from {{organisation_name}} are on {{deployment_name}}. Everyone on the channel can see each other's positions.

{{people_list}}

If someone no longer needs it, <a href="{{deployment_url}}">remove them</a>. If everyone still does, you do not need to do anything. Nobody is removed automatically.$tpl$,
      'Sent once a year to the admins of each organisation on a standing deployment channel.'
    )
    ON CONFLICT (template_key) DO NOTHING;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE deployment_organisations DROP COLUMN IF EXISTS review_sent_at;
    DELETE FROM email_templates WHERE template_key = 'deployment_yearly_review';
  `);
};
