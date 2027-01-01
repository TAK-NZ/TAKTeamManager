/**
 * The reason an administrator gives for denying a request is kept on the request and in the audit log, and is never
 * sent to the person who asked. A template an operator edited, or imports from an older export, can still hold
 * `{{denial_reason}}`; this takes it out before the email is rendered, so neither the reason nor the literal
 * placeholder reaches them. Migration 1792400000000 does the same to the stored row.
 */
const PLACEHOLDER = /\{\{\s*denial_reason\s*\}\}/;
const EVERY_PLACEHOLDER = /\s*\{\{\s*denial_reason\s*\}\}/g;

/** The seeded body, and what is sent when removing the placeholder would leave nothing. */
const DEFAULT_BODY =
  'Hi {{first_name}},\n\nYour request for access to {{team_path}} has been denied.\n\n' +
  'If you have questions, please contact your team administrator.';

/** A subject cannot lose its line, so only the placeholder and a separator left dangling before it go. */
function subjectWithoutReason(subject) {
  if (!PLACEHOLDER.test(subject)) return subject;
  return subject.replace(EVERY_PLACEHOLDER, '').replace(/[\s:–—-]+$/, '');
}

/** Every line holding the placeholder goes, with whatever else is on it ("Reason: ..."). */
function bodyWithoutReason(body) {
  if (!PLACEHOLDER.test(body)) return body;
  const kept = body
    .split('\n')
    .filter((line) => !PLACEHOLDER.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return kept || DEFAULT_BODY;
}

module.exports = { DEFAULT_BODY, subjectWithoutReason, bodyWithoutReason };
