/**
 * People whose TAK groups have changed and who TAK Server should be asked to re-read once Authentik's LDAP outpost has
 * the change. Rows live for a few minutes.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE tak_group_refresh_queue (
      username character varying(255) NOT NULL,
      due_at timestamp with time zone NOT NULL,
      PRIMARY KEY (username, due_at)
    );

    CREATE INDEX idx_tak_group_refresh_queue_due_at ON tak_group_refresh_queue (due_at);
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS tak_group_refresh_queue;');
};
