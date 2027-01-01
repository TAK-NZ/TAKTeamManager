const { DEFAULT_BODY, subjectWithoutReason, bodyWithoutReason } = require('./deniedEmailTemplate');

describe('a denial email template that still holds {{denial_reason}}', () => {
  it('loses the line holding it and the gap that leaves', () => {
    expect(bodyWithoutReason('Hi,\n\nDenied.\n\nReason: {{denial_reason}}\n\nContact us.')).toBe('Hi,\n\nDenied.\n\nContact us.');
    expect(bodyWithoutReason('Hi,\nWhy: {{ denial_reason }}\nBecause {{denial_reason}}\nBye')).toBe('Hi,\nBye');
  });

  it('falls back to the default body rather than send an empty email', () => {
    expect(bodyWithoutReason('Denied: {{denial_reason}}')).toBe(DEFAULT_BODY);
  });

  it('keeps the subject, without the placeholder or a dangling separator', () => {
    expect(subjectWithoutReason('Request denied: {{denial_reason}}')).toBe('Request denied');
    expect(subjectWithoutReason('{{denial_reason}} (request denied)').trim()).toBe('(request denied)');
  });

  it('changes nothing in a template without it', () => {
    const body = 'Hi {{first_name}},\n\n\n\nDenied -';
    expect(bodyWithoutReason(body)).toBe(body);
    expect(subjectWithoutReason('Denied -')).toBe('Denied -');
  });
});
