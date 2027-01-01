/**
 * Joint channels: private, time-limited channels shared between organisations.
 *
 * Separate tables from the overseas deployments on purpose: a joint channel is unlisted, so no deployment query (the
 * Deployments page, join requests, yearly reviews) may ever see one. An ended channel keeps its row, which keeps its
 * name taken: Data Sync missions and data packages belong to a group on TAK Server, so a new channel with an old name
 * could give its members the old content.
 *
 * Email templates are inserted with ON CONFLICT DO NOTHING, so a body an administrator has edited is never overwritten.
 */
exports.shorthands = undefined;

const template = (key, subject, body, description) => `
  INSERT INTO email_templates (template_key, subject_template, body_template, description)
  VALUES ('${key}', '${subject.replace(/'/g, "''")}', $tpl$${body}$tpl$, '${description.replace(/'/g, "''")}')
  ON CONFLICT (template_key) DO NOTHING;
`;

const TEMPLATE_KEYS = [
  'joint_channel_invited',
  'joint_channel_approval_request',
  'joint_channel_invitation_declined',
  'joint_channel_end_reminder'
];

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE joint_channels (
      id serial PRIMARY KEY,
      name character varying(40) NOT NULL,
      name_key character varying(40) NOT NULL UNIQUE,
      description text,
      owner_team_id integer REFERENCES teams(id) ON DELETE SET NULL,
      ends_at date NOT NULL,
      ended_at timestamp with time zone,
      reminded_days integer,
      group_id character varying(255),
      created_by integer REFERENCES users(id) ON DELETE SET NULL,
      created_at timestamp with time zone NOT NULL DEFAULT now()
    );

    CREATE TABLE joint_channel_organisations (
      joint_channel_id integer NOT NULL REFERENCES joint_channels(id) ON DELETE CASCADE,
      team_id integer NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      invited_by integer REFERENCES users(id) ON DELETE SET NULL,
      joined_at timestamp with time zone NOT NULL DEFAULT now(),
      PRIMARY KEY (joint_channel_id, team_id)
    );

    CREATE TABLE joint_channel_additions (
      id serial PRIMARY KEY,
      joint_channel_id integer NOT NULL,
      organisation_id integer NOT NULL,
      team_id integer REFERENCES teams(id) ON DELETE CASCADE,
      user_id integer REFERENCES users(id) ON DELETE CASCADE,
      added_by integer REFERENCES users(id) ON DELETE SET NULL,
      added_at timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT joint_channel_additions_one_target CHECK (num_nonnulls(team_id, user_id) = 1),
      FOREIGN KEY (joint_channel_id, organisation_id)
        REFERENCES joint_channel_organisations(joint_channel_id, team_id) ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX joint_channel_additions_team ON joint_channel_additions (joint_channel_id, team_id) WHERE team_id IS NOT NULL;
    CREATE UNIQUE INDEX joint_channel_additions_user ON joint_channel_additions (joint_channel_id, user_id) WHERE user_id IS NOT NULL;

    CREATE TABLE joint_channel_invitations (
      id serial PRIMARY KEY,
      joint_channel_id integer NOT NULL REFERENCES joint_channels(id) ON DELETE CASCADE,
      team_id integer NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      inviting_team_id integer REFERENCES teams(id) ON DELETE SET NULL,
      invited_by integer REFERENCES users(id) ON DELETE SET NULL,
      invited_at timestamp with time zone NOT NULL DEFAULT now(),
      UNIQUE (joint_channel_id, team_id)
    );

    CREATE TABLE joint_channel_approvals (
      invitation_id integer NOT NULL REFERENCES joint_channel_invitations(id) ON DELETE CASCADE,
      team_id integer NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      approved_by integer REFERENCES users(id) ON DELETE SET NULL,
      approved_at timestamp with time zone NOT NULL DEFAULT now(),
      PRIMARY KEY (invitation_id, team_id)
    );
  `);

  pgm.sql(template(
    'joint_channel_invited',
    'Your organisation is on {{channel_name}}',
    `Hi {{first_name}},
{{organisation_name}} is on {{channel_name}}, shared with {{partner_names}}. It ends on {{end_date}}.
Nobody from your organisation is on it until an admin adds them. <a href="{{channel_url}}">Choose your people</a>. Everyone on the channel can see each other's callsigns and positions.`,
    "Sent to an organisation's admins when it joins a joint channel."
  ));
  pgm.sql(template(
    'joint_channel_approval_request',
    'Approval needed: a new organisation on {{channel_name}}',
    `Hi {{first_name}},
{{inviting_name}} wants to add {{organisation_name}} to {{channel_name}}. Your organisation has people on it, and {{organisation_name}} would see their callsigns and positions.
<a href="{{tasks_url}}">Approve or decline</a>. Nobody new joins until every organisation with people on the channel has approved.`,
    'Sent to the admins of each organisation that must approve a new one on a joint channel.'
  ));
  pgm.sql(template(
    'joint_channel_invitation_declined',
    'An organisation was not added to {{channel_name}}',
    `Hi {{first_name}},
{{declining_name}} declined adding {{organisation_name}} to {{channel_name}}. Nothing else has changed.
<a href="{{channel_url}}">Open the channel</a>.`,
    "Sent to the owning organisation's admins when an invitation is declined."
  ));
  pgm.sql(template(
    'joint_channel_end_reminder',
    '{{channel_name}} ends on {{end_date}}',
    `Hi {{first_name}},
{{channel_name}} ends on {{end_date}}. After that day everyone on it is removed from the channel.
If the work is continuing, the owning organisation can <a href="{{channel_url}}">change the end date</a>. If not, you do not need to do anything.`,
    'Sent to the admins of each organisation on a joint channel before it ends.'
  ));
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS joint_channel_approvals;
    DROP TABLE IF EXISTS joint_channel_invitations;
    DROP TABLE IF EXISTS joint_channel_additions;
    DROP TABLE IF EXISTS joint_channel_organisations;
    DROP TABLE IF EXISTS joint_channels;
    DELETE FROM email_templates WHERE template_key IN (${TEMPLATE_KEYS.map((k) => `'${k}'`).join(', ')});
  `);
};
