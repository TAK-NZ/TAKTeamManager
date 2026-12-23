/**
 * Mark the two callsigns in the callsign_mismatch_notice email with a green
 * tick (assigned = correct) and a red cross (connected = wrong), so the
 * correct one is obvious at a glance.
 *
 * WHY AN UPDATE MIGRATION: the template row is seeded with `ON CONFLICT DO
 * NOTHING` by 1790300000000, so editing an earlier seed never reaches an
 * existing database. Same shape as 1790300000001, which this supersedes.
 *
 * The labels "Assigned callsign:" / "Connected callsign:" stay as text, so the
 * state is never carried by colour alone. The badges are plain Unicode glyphs
 * (no image, so no remote-image or CID attachment) in a filled circle.
 *
 * NO NEWLINES inside the table: EmailService turns every single "\n" in a body
 * into a <br>, and splits paragraphs on "\n\n", either of which would break the
 * markup. Keep the whole table on one line.
 *
 * Scoped by `template_key` and idempotent. `down` restores the blue block
 * without badges (the body 1790300000001 wrote).
 */
const shorthands = undefined;

const badge = (colour, glyph, title) =>
  `<span title="${title}" style="display: inline-block; width: 22px; height: 22px; line-height: 22px; border-radius: 11px; background-color: ${colour}; color: #ffffff; font-weight: bold; font-size: 13px; text-align: center;">${glyph}</span>`;

const row = (colour, glyph, title, label, variable) =>
  `<tr><td width="28" valign="middle" style="padding: 6px 0;">${badge(colour, glyph, title)}</td><td valign="middle" style="padding: 6px 0 6px 6px;"><b>${label}</b><br><code>{{${variable}}}</code></td></tr>`;

const BLOCK_OPEN =
  '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 16px 0;"><tr><td style="background-color: #f0f7ff; border-radius: 8px; border-left: 4px solid #348eda; padding: 10px 20px;">' +
  '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">';
const BLOCK_CLOSE = '</table></td></tr></table>';

// Paragraphs are separated by a BLANK line ("\n\n"); EmailService wraps each
// one in <p>. A single "\n" would become a <br> instead.
const INTRO =
  'Hi {{first_name}},\n\n' +
  'One of your devices is currently connected to the TAK server with a callsign that does not match the callsign assigned to you.\n\n';
const OUTRO =
  '\n\n' +
  'You may add to the end of your assigned callsign (for example "{{assigned_callsign}} (Tablet)"), but the assigned part must stay unchanged. Please correct the callsign in your TAK client.\n\n' +
  'You can review your devices at any time here: {{login_url}}';

const NEW_BODY =
  INTRO +
  BLOCK_OPEN +
  row('#1a7f37', '&#10004;', 'Correct', 'Assigned callsign:', 'assigned_callsign') +
  row('#cf222e', '&#10008;', 'Incorrect', 'Connected callsign:', 'observed_callsign') +
  BLOCK_CLOSE +
  OUTRO;

// The body 1790300000001 wrote.
const PREVIOUS_BODY =
  INTRO +
  '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 16px 0;"><tr><td style="background-color: #f0f7ff; border-radius: 8px; border-left: 4px solid #348eda; padding: 16px 20px;"><b>Assigned callsign:</b> <code>{{assigned_callsign}}</code><br><b>Connected callsign:</b> <code>{{observed_callsign}}</code></td></tr></table>' +
  OUTRO;

const up = (pgm) => {
  pgm.sql(`
    UPDATE email_templates
       SET body_template = $tpl$${NEW_BODY}$tpl$
     WHERE template_key = 'callsign_mismatch_notice';
  `);
};

const down = (pgm) => {
  pgm.sql(`
    UPDATE email_templates
       SET body_template = $tpl$${PREVIOUS_BODY}$tpl$
     WHERE template_key = 'callsign_mismatch_notice';
  `);
};

module.exports = {
  shorthands,
  up,
  down,
  // Exported for the structural test only; node-pg-migrate ignores extra keys.
  NEW_BODY,
  PREVIOUS_BODY
};
