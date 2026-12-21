/**
 * The Content-Security-Policy in server/index.js allows this origin and nothing else: no third-party script, frame, image or
 * connection. It used to allow Google (reCAPTCHA) and Gravatar. server/index.js starts the server when it is loaded, so this
 * reads the directives from the source instead of running it.
 */
const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
function cspDirectives() {
  const start = source.indexOf('contentSecurityPolicy');
  const open = source.indexOf('directives: {', start);
  const close = source.indexOf('\n      }\n', open);
  expect(start).toBeGreaterThan(-1);
  expect(open).toBeGreaterThan(start);
  expect(close).toBeGreaterThan(open);
  return source.slice(open, close);
}
describe('Content-Security-Policy directives', () => {
  it('names no external origin', () => {
    expect(cspDirectives()).not.toMatch(/https?:\/\//);
  });
  it.each(['google.com', 'gstatic.com', 'gravatar.com', 'recaptcha.net'])('does not mention %s anywhere in server/index.js code', (host) => {
    const code = source.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    expect(code).not.toContain(host);
  });
  it('keeps the restrictive base: self for default, script, connect and frame; no objects', () => {
    const directives = cspDirectives();
    expect(directives).toMatch(/defaultSrc: \["'self'"\]/);
    expect(directives).toMatch(/scriptSrc: \["'self'"\]/);
    expect(directives).toMatch(/connectSrc: \["'self'"\]/);
    expect(directives).toMatch(/frameSrc: \["'self'"\]/);
    expect(directives).toMatch(/objectSrc: \["'none'"\]/);
  });
});
