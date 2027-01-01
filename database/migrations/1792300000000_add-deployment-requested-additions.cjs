/**
 * Which people asked to be on a deployment. Only they may leave it again; the others were put on it by their
 * organisation. Additions made before this count as the organisation's.
 */
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql('ALTER TABLE deployment_additions ADD COLUMN requested boolean NOT NULL DEFAULT false;');
};

exports.down = (pgm) => {
  pgm.sql('ALTER TABLE deployment_additions DROP COLUMN IF EXISTS requested;');
};
