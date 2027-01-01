/**
 * Overseas deployment channels.
 *
 * `deployments` holds one row per country (the channel `Overseas - <Country>`); a temporary one that has ended keeps
 * its row and Authentik group and is reopened by creating the country again. `deployment_organisations` is who takes
 * part, and `deployment_additions` is which of its people each organisation added: a person, or a team (access follows
 * the team's membership; the organisation's own team id means "everyone").
 *
 * The table names deliberately differ from the removed `deployment_channels` feature.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE deployments (
      id serial PRIMARY KEY,
      country_code varchar(3) NOT NULL UNIQUE,
      description text,
      owner_team_id integer REFERENCES teams(id) ON DELETE SET NULL,
      ends_at date,
      ended_at timestamp with time zone,
      listed boolean NOT NULL DEFAULT true,
      group_id varchar(255),
      created_by integer REFERENCES users(id) ON DELETE SET NULL,
      created_at timestamp with time zone NOT NULL DEFAULT now()
    );

    CREATE TABLE deployment_organisations (
      deployment_id integer NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
      team_id integer NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      joined_at timestamp with time zone NOT NULL DEFAULT now(),
      invited_by integer REFERENCES users(id) ON DELETE SET NULL,
      PRIMARY KEY (deployment_id, team_id)
    );

    CREATE TABLE deployment_additions (
      id serial PRIMARY KEY,
      deployment_id integer NOT NULL,
      organisation_id integer NOT NULL,
      team_id integer REFERENCES teams(id) ON DELETE CASCADE,
      user_id integer REFERENCES users(id) ON DELETE CASCADE,
      added_by integer REFERENCES users(id) ON DELETE SET NULL,
      added_at timestamp with time zone NOT NULL DEFAULT now(),
      CONSTRAINT deployment_additions_one_target CHECK (num_nonnulls(team_id, user_id) = 1),
      FOREIGN KEY (deployment_id, organisation_id)
        REFERENCES deployment_organisations(deployment_id, team_id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX deployment_additions_team ON deployment_additions (deployment_id, team_id) WHERE team_id IS NOT NULL;
    CREATE UNIQUE INDEX deployment_additions_user ON deployment_additions (deployment_id, user_id) WHERE user_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS deployment_additions;
    DROP TABLE IF EXISTS deployment_organisations;
    DROP TABLE IF EXISTS deployments;
  `);
};
