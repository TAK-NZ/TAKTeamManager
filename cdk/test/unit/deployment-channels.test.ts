import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { synthTemplate } from '../__helpers__/synth';
import { deploymentEnvironment } from '../../lib/utils/deployments';

/**
 * Overseas deployment settings (app.deploymentChannels / --context deploymentChannelsEnabled). The web task (the page)
 * and the Sync_Worker (the Authentik groups and emails) get the same values. On in both cdk.json profiles.
 */
const CONTEXT = { usePreBuiltImages: 'true', imageTag: 'v1.2.3' };
const SETTINGS = { enabled: true, reminderDays: [14, 3], reviewIntervalDays: 365 };

interface Container {
  Name: string;
  Environment?: Array<{ Name: string; Value: unknown }>;
}

function deploymentByContainer(template: Template): Record<string, Record<string, unknown>> {
  const containers = Object.values(template.findResources('AWS::ECS::TaskDefinition'))
    .flatMap((def: any) => def.Properties.ContainerDefinitions as Container[]);
  return Object.fromEntries(containers
    .map((c) => [c.Name, Object.fromEntries((c.Environment ?? [])
      .filter((e) => e.Name.startsWith('DEPLOYMENT_'))
      .map((e) => [e.Name, e.Value]))] as const)
    .filter(([, env]) => Object.keys(env).length > 0));
}

describe('cdk.json', () => {
  it('carries the settings in both profiles, switched on', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../cdk.json'), 'utf8'));
    for (const env of ['dev-test', 'prod']) {
      expect(cdkJson.context[env].app.deploymentChannels).toEqual(SETTINGS);
    }
  });
});

describe.each(['dev-test', 'prod'] as const)('%s', (envType) => {
  const expected = (enabled: string) => ({
    DEPLOYMENT_CHANNELS_ENABLED: enabled,
    DEPLOYMENT_REMINDER_DAYS: '14,3',
    DEPLOYMENT_REVIEW_INTERVAL_DAYS: '365'
  });

  it('gives the web task and the sync worker the settings, switched on', () => {
    const { template } = synthTemplate(envType, CONTEXT);
    expect(deploymentByContainer(template))
      .toEqual({ AppContainer: expected('true'), SyncWorkerContainer: expected('true') });
  });

  it('is switched off for both with --context deploymentChannelsEnabled=false', () => {
    const { template } = synthTemplate(envType, { ...CONTEXT, deploymentChannelsEnabled: 'false' });
    expect(deploymentByContainer(template))
      .toEqual({ AppContainer: expected('false'), SyncWorkerContainer: expected('false') });
  });
});

describe('deploymentEnvironment', () => {
  it.each([
    ['enabled', { enabled: undefined }],
    ['reminderDays', { reminderDays: [] }],
    ['reviewIntervalDays', { reviewIntervalDays: 0 }]
  ])('refuses a bad %s, naming it', (key, override) => {
    expect(() => deploymentEnvironment({ ...SETTINGS, ...override } as any))
      .toThrow(`app.deploymentChannels.${key}`);
  });

  it('refuses a missing block', () => {
    expect(() => deploymentEnvironment(undefined as any)).toThrow('app.deploymentChannels is missing');
  });
});
