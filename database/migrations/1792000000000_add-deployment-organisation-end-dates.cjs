/**
 * A country channel belongs to everyone on it: each organisation has its own end date (and its own reminder), and
 * there is no longer an unlisted deployment, which would block the country for everyone else.
 *
 * `deployments.ends_at` stays: it is the latest of the organisations' dates, and the date a new one starts with.
 */
exports.shorthands = undefined;

const template = (subject, body, description) => `
  UPDATE email_templates
  SET subject_template = '${subject.replace(/'/g, "''")}',
      body_template = $tpl$${body}$tpl$,
      description = '${description.replace(/'/g, "''")}'
  WHERE template_key = 'deployment_end_reminder';
`;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE deployment_organisations ADD COLUMN ends_at date, ADD COLUMN reminded_days integer;

    UPDATE deployment_organisations o SET ends_at = d.ends_at FROM deployments d WHERE d.id = o.deployment_id;

    ALTER TABLE deployments DROP COLUMN listed, DROP COLUMN reminded_days;
  `);
  pgm.sql(template(
    "{{deployment_name}}: your organisation's end date is {{end_date}}",
    `Hi {{first_name}},

The end date of {{organisation_name}} on {{deployment_name}} is {{end_date}}. After that day its people are removed from the channel. Other organisations keep the channel until their own dates.

If your people are staying longer, <a href="{{deployment_url}}">change the end date</a>. If not, you do not need to do anything.`,
    "Sent to an organisation's admins before its end date on a temporary deployment."
  ));
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE deployments ADD COLUMN listed boolean NOT NULL DEFAULT true, ADD COLUMN reminded_days integer;
    ALTER TABLE deployment_organisations DROP COLUMN ends_at, DROP COLUMN reminded_days;
  `);
  pgm.sql(template(
    '{{deployment_name}} ends on {{end_date}}',
    `Hi {{first_name}},

{{deployment_name}} ends on {{end_date}}. After that day everyone on it is removed from the channel.

If the deployment is continuing, <a href="{{deployment_url}}">extend the end date</a>. If it is over, you do not need to do anything.`,
    'Sent to the admins of the owning organisation before a temporary deployment ends.'
  ));
};
