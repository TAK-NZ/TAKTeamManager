/**
 * `1791500000000_callsign-mismatch-email-tick-cross.cjs` marks the assigned callsign with a green tick and the
 * connected one with a red cross. The labels stay as text, so the state is not carried by colour alone, and the table
 * must stay on ONE line because EmailService turns every single "\n" into a <br> and splits paragraphs on "\n\n".
 */
const migration = require('../1791500000000_callsign-mismatch-email-tick-cross.cjs');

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

describe('callsign mismatch email tick/cross migration', () => {
  const up = sqlOf(migration.up);
  const down = sqlOf(migration.down);
  const { NEW_BODY, PREVIOUS_BODY } = migration;

  it('rewrites only the callsign_mismatch_notice body', () => {
    expect(up).toContain("WHERE template_key = 'callsign_mismatch_notice'");
    expect(down).toContain("WHERE template_key = 'callsign_mismatch_notice'");
    expect(up).toContain(NEW_BODY);
    expect(down).toContain(PREVIOUS_BODY);
  });

  it('shows a green tick on the assigned callsign and a red cross on the connected one, each beside its text label', () => {
    const assigned = NEW_BODY.match(/<tr>(?:(?!<\/tr>).)*Assigned callsign:(?:(?!<\/tr>).)*<\/tr>/)[0];
    const connected = NEW_BODY.match(/<tr>(?:(?!<\/tr>).)*Connected callsign:(?:(?!<\/tr>).)*<\/tr>/)[0];
    expect(assigned).toContain('&#10004;');
    expect(assigned).toContain('#1a7f37');
    expect(assigned).toContain('{{assigned_callsign}}');
    expect(connected).toContain('&#10008;');
    expect(connected).toContain('#cf222e');
    expect(connected).toContain('{{observed_callsign}}');
  });

  it('keeps the table on one line so EmailService renders it as a single block', () => {
    const table = NEW_BODY.match(/<table.*<\/table>/s)[0];
    expect(table).not.toContain('\n');
    const html = toBodyHtml(NEW_BODY);
    expect(html.match(/<table/g)).toHaveLength(2);
    expect(html).not.toMatch(/<table[^>]*>\s*<br>/);
    expect(html).not.toMatch(/<br><\/?(tr|td|table)/);
  });

  it('keeps every template variable the CallsignPoller supplies', () => {
    for (const v of ['first_name', 'assigned_callsign', 'observed_callsign', 'login_url']) {
      expect(NEW_BODY).toContain(`{{${v}}}`);
    }
  });

  it('down restores the earlier body, which has no badges', () => {
    expect(PREVIOUS_BODY).not.toContain('&#10004;');
    expect(PREVIOUS_BODY).not.toContain('&#10008;');
  });
});
