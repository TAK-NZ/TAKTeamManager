import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { synthTemplate } from '../__helpers__/synth';
import { inactivityEnvironment } from '../../lib/utils/inactivity';

/**
 * Inactive-account settings (app.inactivitySuspension / --context inactivitySuspensionEnabled). The web task (the
 * report) and the Sync_Worker (reminders and suspension) get the same values. On in the prod profile, off in dev-test.
 */
const CONTEXT = { usePreBuiltImages: 'true', imageTag: 'v1.2.3' };
const SETTINGS = { enabled: false, suspendAfterDays: 365, adminSuspendAfterDays: 183, reminderDays: [60, 30, 7] };

interface Container {
  Name: string;
  Environment?: Array<{ Name: string; Value: unknown }>;
}

function inactivityByContainer(template: Template): Record<string, Record<string, unknown>> {
  const containers = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
    .flatMap((def: any) => def.Properties.ContainerDefinitions as Container[]);
  return Object.fromEntries(containers
    .map((c) => [c.Name, Object.fromEntries((c.Environment ?? [])
      .filter((e) => e.Name.startsWith('INACTIVITY_'))
      .map((e) => [e.Name, e.Value]))] as const)
    .filter(([, env]) => Object.keys(env).length > 0));
}

describe('cdk.json', () => {
  it('carries the settings in both profiles, with suspension on in prod only', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../cdk.json'), 'utf8'));
    expect(cdkJson.context['dev-test'].app.inactivitySuspension).toEqual(SETTINGS);
    expect(cdkJson.context.prod.app.inactivitySuspension).toEqual({ ...SETTINGS, enabled: true });
  });
});

describe.each(['dev-test', 'prod'] as const)('%s', (envType) => {
  const expected = (enabled: string) => ({
    INACTIVITY_SUSPENSION_ENABLED: enabled,
    INACTIVITY_SUSPEND_AFTER_DAYS: '365',
    INACTIVITY_ADMIN_SUSPEND_AFTER_DAYS: '183',
    INACTIVITY_REMINDER_DAYS: '60,30,7'
  });

  const byDefault = envType === 'prod' ? 'true' : 'false';

  it(`gives the web task and the sync worker the settings, with suspension ${byDefault} by default`, () => {
    const { template } = synthTemplate(envType, CONTEXT);
    expect(inactivityByContainer(template))
      .toEqual({ AppContainer: expected(byDefault), SyncWorkerContainer: expected(byDefault) });
  });

  it('is switched off for both with --context inactivitySuspensionEnabled=false', () => {
    const { template } = synthTemplate(envType, { ...CONTEXT, inactivitySuspensionEnabled: 'false' });
    expect(inactivityByContainer(template))
      .toEqual({ AppContainer: expected('false'), SyncWorkerContainer: expected('false') });
  });

  it('is switched on for both with --context inactivitySuspensionEnabled=true', () => {
    const { template } = synthTemplate(envType, { ...CONTEXT, inactivitySuspensionEnabled: 'true' });
    expect(inactivityByContainer(template))
      .toEqual({ AppContainer: expected('true'), SyncWorkerContainer: expected('true') });
  });
});

describe('inactivityEnvironment', () => {
  it.each([
    ['suspendAfterDays', { suspendAfterDays: undefined }],
    ['adminSuspendAfterDays', { adminSuspendAfterDays: 0 }],
    ['reminderDays', { reminderDays: [] }],
    ['reminderDays', { reminderDays: [200, 7] }]
  ])('refuses a bad %s, naming it', (key, override) => {
    expect(() => inactivityEnvironment({ ...SETTINGS, ...override } as any))
      .toThrow(`app.inactivitySuspension.${key}`);
  });

  it('refuses a missing block', () => {
    expect(() => inactivityEnvironment(undefined as any)).toThrow('app.inactivitySuspension is missing');
  });
});
