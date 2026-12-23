/**
 * `1791600000000_callsign-mismatch-email-badge-images.cjs` replaces the font-character tick and cross (which each mail
 * client drew in its own font) with two hosted images. The labels stay as text, so the state is not carried by the
 * badge alone, and the table must stay on ONE line because EmailService turns every single "\n" into a <br> and
 * splits paragraphs on "\n\n".
 */
const glyphMigration = require('../1791500000000_callsign-mismatch-email-tick-cross.cjs');
const migration = require('../1791600000000_callsign-mismatch-email-badge-images.cjs');

function sqlOf(fn) {
  const statements = [];
  fn({ sql: (s) => statements.push(s) });
  return statements.join('\n');
}

// Same conversion EmailService.sendEmail applies to a template body.
function toBodyHtml(body) {
  return body
    .split('\n\n')
    .map((para) => `<p>${para.replace(/\n/g, '<br>')}</p>`)
    .join('');
}

describe('callsign mismatch email badge images migration', () => {
  const up = sqlOf(migration.up);
  const down = sqlOf(migration.down);
  const { NEW_BODY, PREVIOUS_BODY, IMAGE_BASE } = migration;
  const rowOf = (label) => {
    const m = NEW_BODY.match(new RegExp(`<tr>(?:(?!</tr>).)*${label}(?:(?!</tr>).)*</tr>`));
    if (!m) throw new Error(`no table row for "${label}" in the new body`);
    return m[0];
  };

  it('rewrites only the callsign_mismatch_notice body', () => {
    expect(up).toContain("WHERE template_key = 'callsign_mismatch_notice'");
    expect(down).toContain("WHERE template_key = 'callsign_mismatch_notice'");
    expect(up).toContain(NEW_BODY);
    expect(down).toContain(PREVIOUS_BODY);
  });

  it('loads the images from the TAK.NZ site, next to the logo', () => {
    expect(IMAGE_BASE).toBe('https://tak.nz/images/email/');
    const emailBase = require('fs').readFileSync(require('path').join(__dirname, '../../../server/templates/emailBase.js'), 'utf8');
    expect(emailBase).toContain('https://tak.nz/images/logo/');
  });

  it('puts the correct badge on the assigned callsign and the incorrect one on the connected callsign, each with alt text and a text label', () => {
    const assigned = rowOf('Assigned callsign:');
    const connected = rowOf('Connected callsign:');
    expect(assigned).toContain(`src="${IMAGE_BASE}badge-correct.png"`);
    expect(assigned).toContain('alt="Correct"');
    expect(assigned).toContain('{{assigned_callsign}}');
    expect(connected).toContain(`src="${IMAGE_BASE}badge-incorrect.png"`);
    expect(connected).toContain('alt="Incorrect"');
    expect(connected).toContain('{{observed_callsign}}');
  });

  it('gives each image explicit pixel dimensions so the layout holds while it loads or is blocked', () => {
    const imgs = NEW_BODY.match(/<img [^>]*>/g);
    expect(imgs).toHaveLength(2);
    for (const img of imgs) {
      expect(img).toContain('width="22"');
      expect(img).toContain('height="22"');
    }
  });

  it('uses no font character as a badge any more', () => {
    expect(NEW_BODY).not.toContain('&#10004;');
    expect(NEW_BODY).not.toContain('&#10008;');
  });

  it('keeps the table on one line so EmailService renders it as a single block', () => {
    const table = NEW_BODY.match(/<table.*<\/table>/s)[0];
    expect(table).not.toContain('\n');
    const html = toBodyHtml(NEW_BODY);
    expect(html.match(/<table/g)).toHaveLength(2);
    expect(html).not.toMatch(/<br><\/?(tr|td|table|img)/);
  });

  it('keeps every template variable the CallsignPoller supplies and the four paragraphs', () => {
    for (const v of ['first_name', 'assigned_callsign', 'observed_callsign', 'login_url']) {
      expect(NEW_BODY).toContain(`{{${v}}}`);
    }
    expect(NEW_BODY.split('\n\n')).toHaveLength(5);
  });

  it('down restores exactly the body the previous migration wrote', () => {
    expect(PREVIOUS_BODY).toBe(glyphMigration.NEW_BODY);
  });
});
