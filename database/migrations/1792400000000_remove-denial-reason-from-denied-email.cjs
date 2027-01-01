/**
 * Stop telling a requester why their request was denied: take `{{denial_reason}}` out of the stored
 * `access_request_denied` template, which an operator may have edited. Every line holding it goes; the subject loses
 * only the placeholder. The seed in database/init.js cannot do this, as it never updates an existing row.
 *
 * `down` restores the seeded body only where it was not edited since; removed lines of an edited template are gone.
 */
const shorthands = undefined;

const NEW_BODY = `Hi {{first_name}},

Your request for access to {{team_path}} has been denied.

If you have questions, please contact your team administrator.`;

const OLD_BODY = `Hi {{first_name}},

Your request for access to {{team_path}} has been denied.

Reason: {{denial_reason}}

If you have questions, please contact your team administrator.`;

const PLACEHOLDER = String.raw`\{\{\s*denial_reason\s*\}\}`;

const up = (pgm) => {
  pgm.sql(`
    UPDATE email_templates
       SET body_template = COALESCE(NULLIF(btrim(regexp_replace(
             regexp_replace(body_template, $re$(^|\\n)[^\\n]*${PLACEHOLDER}[^\\n]*$re$, '', 'g'),
             $re$\\n{3,}$re$, E'\\n\\n', 'g'), E' \\r\\n\\t'), ''), $tpl$${NEW_BODY}$tpl$)
     WHERE template_key = 'access_request_denied' AND body_template ~ $re$${PLACEHOLDER}$re$;

    UPDATE email_templates
       SET subject_template = regexp_replace(
             regexp_replace(subject_template, $re$\\s*${PLACEHOLDER}$re$, '', 'g'),
             $re$[\\s:–—-]+$$re$, '')
     WHERE template_key = 'access_request_denied' AND subject_template ~ $re$${PLACEHOLDER}$re$;
  `);
};

const down = (pgm) => {
  pgm.sql(`
    UPDATE email_templates
       SET body_template = $tpl$${OLD_BODY}$tpl$
     WHERE template_key = 'access_request_denied' AND body_template = $tpl$${NEW_BODY}$tpl$;
  `);
};

module.exports = { shorthands, up, down };
