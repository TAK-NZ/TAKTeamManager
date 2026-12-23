import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { synthTemplate } from '../__helpers__/synth';

/**
 * CloudTAK login sessions wiring (app.cloudtakSessionsEnabled / --context cloudtakSessionsEnabled).
 *
 * CloudTAK's session manager token is imported from the CloudTAK stack's export and reaches the web task AND the
 * Sync_Worker, as CLOUDTAK_SESSIONS_TOKEN (an ECS secret, never a literal) together with CLOUDTAK_SESSIONS_ENABLED=true.
 * The worker needs it because the SubscriptionPoller runs there and lists CloudTAK sessions to split the daily client mix
 * (without it the poller sees the feature as off and the "Daily active, by device" chart shows "CloudTAK (not split)").
 * On in both
 * cdk.json profiles; `--context cloudtakSessionsEnabled=false` leaves the import out for a stack whose CloudTAK has no export.
 */
const CONTEXT = { usePreBuiltImages: 'true', imageTag: 'v1.2.3' };

interface Container {
  Name: string;
  Environment?: Array<{ Name: string; Value: unknown }>;
  Secrets?: Array<{ Name: string; ValueFrom: unknown }>;
}

function containers(template: Template): Array<{ family: string; container: Container }> {
  const defs = template.findResources('AWS::ECS::TaskDefinition');
  return Object.values(defs).flatMap((def: any) =>
    (def.Properties.ContainerDefinitions as Container[]).map((container) => ({
      family: String(def.Properties.Family ?? JSON.stringify(def.Properties.Family)),
      container
    }))
  );
}

function envNames(c: Container): string[] {
  return (c.Environment ?? []).map((e) => e.Name);
}
function secretNames(c: Container): string[] {
  return (c.Secrets ?? []).map((s) => s.Name);
}

describe('cdk.json', () => {
  it('turns cloudtakSessionsEnabled on in both profiles', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../cdk.json'), 'utf8'));
    for (const env of ['dev-test', 'prod']) {
      expect(cdkJson.context[env].app.cloudtakSessionsEnabled).toBe(true);
    }
  });
});

describe('cloudtakSessionsEnabled', () => {
  for (const envType of ['dev-test', 'prod'] as const) {
    describe(envType, () => {
      it('off (--context cloudtakSessionsEnabled=false): no import, no flag, no token', () => {
        const { template } = synthTemplate(envType, { ...CONTEXT, cloudtakSessionsEnabled: 'false' });
        const all = containers(template);
        expect(all.length).toBeGreaterThan(0);
        for (const { container } of all) {
          expect(envNames(container)).not.toContain('CLOUDTAK_SESSIONS_ENABLED');
          expect(secretNames(container)).not.toContain('CLOUDTAK_SESSIONS_TOKEN');
        }
        expect(JSON.stringify(template.toJSON())).not.toContain('SessionManagerTokenSecretArn');
      });

      it('on (the default): imports the CloudTAK export and gives the token to the web task and the sync worker, and to no other container', () => {
        const { template } = synthTemplate(envType, CONTEXT);
        const withToken = containers(template).filter(({ container }) => secretNames(container).includes('CLOUDTAK_SESSIONS_TOKEN'));
        // Anti-vacuity: exactly the two containers, each found by name
        expect(withToken.map(({ container }) => container.Name).sort()).toEqual(['AppContainer', 'SyncWorkerContainer']);
        for (const { container } of withToken) {
          const flag = (container.Environment ?? []).find((e) => e.Name === 'CLOUDTAK_SESSIONS_ENABLED');
          expect({ name: container.Name, flag: flag?.Value }).toEqual({ name: container.Name, flag: 'true' });
          // The token is an ECS secret, never a literal in the task definition
          expect(JSON.stringify(container.Environment)).not.toContain('CLOUDTAK_SESSIONS_TOKEN');
        }
        expect(JSON.stringify(template.toJSON())).toContain('-CloudTAK-SessionManagerTokenSecretArn');
        // Nothing else carries the flag or the token
        const carriers = new Set(withToken.map(({ container }) => container));
        for (const other of containers(template).filter((c) => !carriers.has(c.container))) {
          expect(secretNames(other.container)).not.toContain('CLOUDTAK_SESSIONS_TOKEN');
          expect(envNames(other.container)).not.toContain('CLOUDTAK_SESSIONS_ENABLED');
        }
      });
    });
  }
  it('lets the execution role read the imported secret so ECS can inject it at start', () => {
    const { template } = synthTemplate('dev-test', { ...CONTEXT, cloudtakSessionsEnabled: 'true' });
    const policies = template.findResources('AWS::IAM::Policy');
    const grants = Object.values(policies).filter((p: any) =>
      JSON.stringify(p.Properties.PolicyDocument).includes('SessionManagerTokenSecretArn')
    );
    // Both execution roles (web task and sync worker) read it, each through its own policy
    const roles = grants.flatMap((p: any) => (p.Properties.Roles as Array<{ Ref: string }>).map((r) => r.Ref));
    expect(roles.filter((r) => /^AppServiceExecutionRole/.test(r))).not.toHaveLength(0);
    expect(roles.filter((r) => /^SyncWorkerServiceExecutionRole/.test(r))).not.toHaveLength(0);
  });
});
