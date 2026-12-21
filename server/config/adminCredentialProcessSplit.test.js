/**
 * Structural guard: the web process starts without the TAK Server admin
 * credential, the Sync_Worker requires it, and the web process never loads
 * the services that use it.
 *
 * Only the Sync_Worker calls TAK Server's admin API. If the web process begins
 * to need the credential, the deployment must give it one again, so this test
 * has to fail first rather than the web task failing at startup.
 */
const fs = require('fs');
const path = require('path');

const SERVER_ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(SERVER_ROOT, rel), 'utf8');

// Files that use the admin credential. Only the worker side may load them.
const ADMIN_API_USERS = [
  'TakServerService',
  'AdminCredentialLoader',
  'AdminCredentialRefreshJob',
  'TakCertificateRevocationService',
  'DeviceSync',
  'SubscriptionPoller',
  'CallsignPoller'
];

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

describe('TAK Server admin credential is a Sync_Worker-only dependency', () => {
  it('starts the web process without requiring the credential', () => {
    expect(read('index.js')).toMatch(/validateConfig\(\s*process\.env,\s*\{\s*requireTakAdminCredential:\s*false\s*\}\s*\)/);
  });

  it('starts the Sync_Worker with the credential required', () => {
    const src = read('workers/syncWorker.js');
    expect(src).toMatch(/validateConfig\(\)\.then\(/);
    expect(src).not.toMatch(/requireTakAdminCredential/);
  });

  it('is loaded only by the worker and the modules it owns', () => {
    const files = listSourceFiles(SERVER_ROOT);
    const importers = [];
    for (const file of files) {
      const rel = path.relative(SERVER_ROOT, file).split(path.sep).join('/');
      const src = fs.readFileSync(file, 'utf8');
      for (const name of ADMIN_API_USERS) {
        if (new RegExp(`require\\(['"][^'"]*/${name}['"]\\)`).test(src)) importers.push(`${rel} -> ${name}`);
      }
    }
    // Anti-vacuity: the worker does load them.
    expect(importers.some((i) => i.startsWith('workers/syncWorker.js'))).toBe(true);
    const outside = importers.filter((i) => {
      const from = i.split(' -> ')[0];
      return from !== 'workers/syncWorker.js' && !ADMIN_API_USERS.some((n) => from === `services/${n}.js`);
    });
    expect(outside).toEqual([]);
  });
});
