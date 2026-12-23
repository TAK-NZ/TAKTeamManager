/**
 * Draw the tick and cross of the callsign_mismatch_notice email as two small images instead of font characters.
 *
 * WHY: 1791500000000 drew them as Unicode glyphs (a heavy check mark and a heavy ballot X) in a coloured circle. Which
 * font a mail client picks for those characters differs by platform, and on some the tick came out as a different
 * style from the cross (found on Test (PDX) in a real mail client). An image is drawn the same everywhere.
 *
 * The two PNGs (44x44, shown at 22x22 for sharpness on dense screens) are hosted by the TAK.NZ site, next to the
 * logo the email wrapper (`server/templates/emailBase.js`) already loads from the same host:
 *   https://tak.nz/images/email/badge-correct.png
 *   https://tak.nz/images/email/badge-incorrect.png
 * They must be published BEFORE this migration runs, or the badges are broken images.
 *
 * The meaning is still carried by text: the "Assigned callsign:" / "Connected callsign:" labels stay, and a client that
 * blocks remote images shows the alt text ("Correct" / "Incorrect") in place of the badge.
 *
 * NO NEWLINES inside the table (EmailService turns every single "\n" in a body into a <br> and splits paragraphs on
 * "\n\n"). Scoped by `template_key`; idempotent. `down` restores the glyph body 1791500000000 wrote.
 */
const shorthands = undefined;

const IMAGE_BASE = 'https://tak.nz/images/email/';

const badge = (file, alt) =>
  `<img src="${IMAGE_BASE}${file}" width="22" height="22" alt="${alt}" style="display: block; border: 0; width: 22px; height: 22px;">`;

const row = (file, alt, label, variable) =>
  `<tr><td width="28" valign="middle" style="padding: 6px 0;">${badge(file, alt)}</td><td valign="middle" style="padding: 6px 0 6px 6px;"><b>${label}</b><br><code>{{${variable}}}</code></td></tr>`;

const BLOCK_OPEN =
  '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 16px 0;"><tr><td style="background-color: #f0f7ff; border-radius: 8px; border-left: 4px solid #348eda; padding: 10px 20px;">' +
  '<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">';
const BLOCK_CLOSE = '</table></td></tr></table>';

// Paragraphs are separated by a BLANK line ("\n\n"); EmailService wraps each one in <p>.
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
  row('badge-correct.png', 'Correct', 'Assigned callsign:', 'assigned_callsign') +
  row('badge-incorrect.png', 'Incorrect', 'Connected callsign:', 'observed_callsign') +
  BLOCK_CLOSE +
  OUTRO;

// The body 1791500000000 wrote (font-character badges).
const PREVIOUS_BODY = "Hi {{first_name}},\n\nOne of your devices is currently connected to the TAK server with a callsign that does not match the callsign assigned to you.\n\n<table role=\"presentation\" cellpadding=\"0\" cellspacing=\"0\" border=\"0\" width=\"100%\" style=\"margin: 16px 0;\"><tr><td style=\"background-color: #f0f7ff; border-radius: 8px; border-left: 4px solid #348eda; padding: 10px 20px;\"><table role=\"presentation\" cellpadding=\"0\" cellspacing=\"0\" border=\"0\" width=\"100%\"><tr><td width=\"28\" valign=\"middle\" style=\"padding: 6px 0;\"><span title=\"Correct\" style=\"display: inline-block; width: 22px; height: 22px; line-height: 22px; border-radius: 11px; background-color: #1a7f37; color: #ffffff; font-weight: bold; font-size: 13px; text-align: center;\">&#10004;</span></td><td valign=\"middle\" style=\"padding: 6px 0 6px 6px;\"><b>Assigned callsign:</b><br><code>{{assigned_callsign}}</code></td></tr><tr><td width=\"28\" valign=\"middle\" style=\"padding: 6px 0;\"><span title=\"Incorrect\" style=\"display: inline-block; width: 22px; height: 22px; line-height: 22px; border-radius: 11px; background-color: #cf222e; color: #ffffff; font-weight: bold; font-size: 13px; text-align: center;\">&#10008;</span></td><td valign=\"middle\" style=\"padding: 6px 0 6px 6px;\"><b>Connected callsign:</b><br><code>{{observed_callsign}}</code></td></tr></table></td></tr></table>\n\nYou may add to the end of your assigned callsign (for example \"{{assigned_callsign}} (Tablet)\"), but the assigned part must stay unchanged. Please correct the callsign in your TAK client.\n\nYou can review your devices at any time here: {{login_url}}";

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
  PREVIOUS_BODY,
  IMAGE_BASE
};
