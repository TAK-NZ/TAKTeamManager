/**
 * Structural guard: an access request becomes 'approved' through exactly one
 * code path, and that path is reachable from exactly one authorized route.
 *
 * Sign-up codes and other sign-up inputs may only affect eligibility or
 * pre-selection. If this test fails, a new path can approve a request without
 * the `request:approve` permission check and needs deliberate review.
 */
const fs = require('fs');
const path = require('path');

const SERVER_ROOT = path.resolve(__dirname, '..', '..');

function listSourceFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
      out.push(...listSourceFiles(full));
    } else if (entry.name.endsWith('.js') && !/\.test\.js$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const rel = (f) => path.relative(SERVER_ROOT, f).split(path.sep).join('/');
const files = listSourceFiles(SERVER_ROOT);

describe('access request approval has a single path', () => {
  it('writes status = approved only in RequestApprovalService', () => {
    const writers = files
      .filter((f) => /SET\s+status\s*=\s*'approved'/i.test(fs.readFileSync(f, 'utf8')))
      .map(rel);
    expect(writers).toEqual(['services/RequestApprovalService.js']);
  });

  it('calls approveRequest only from the requests route', () => {
    const callers = files
      .filter((f) => /\.approveRequest\(/.test(fs.readFileSync(f, 'utf8')))
      .map(rel);
    expect(callers).toEqual(['routes/requests.js']);
  });

  it('guards the approve route with authentication and the request:approve permission', () => {
    const src = fs.readFileSync(path.join(SERVER_ROOT, 'routes/requests.js'), 'utf8');
    const match = src.match(/router\.post\(\s*'\/:requestId\/approve'([\s\S]*?)async\s*\(/);
    expect(match).not.toBeNull();
    expect(match[1]).toMatch(/authenticateToken/);
    expect(match[1]).toMatch(/authorize/);
  });
});
