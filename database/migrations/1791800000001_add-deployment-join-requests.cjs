/**
 * Requests to join a deployment: a member asks their own organisation's admins (`user_id` set), or an organisation
 * asks the deployment's owner (`user_id` NULL). A decided request is deleted; the audit log keeps the decision.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE deployment_join_requests (
      id serial PRIMARY KEY,
      deployment_id integer NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
      organisation_id integer NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      user_id integer REFERENCES users(id) ON DELETE CASCADE,
      requested_by integer REFERENCES users(id) ON DELETE SET NULL,
      requested_at timestamp with time zone NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX deployment_join_requests_organisation
      ON deployment_join_requests (deployment_id, organisation_id) WHERE user_id IS NULL;
    CREATE UNIQUE INDEX deployment_join_requests_user
      ON deployment_join_requests (deployment_id, user_id) WHERE user_id IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS deployment_join_requests;');
};
