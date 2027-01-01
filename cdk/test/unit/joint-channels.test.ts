import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { synthTemplate } from '../__helpers__/synth';
import { jointChannelEnvironment } from '../../lib/utils/joint-channels';

/** Joint channel settings (app.jointChannels / --context jointChannelsEnabled): the web task and the sync worker. */
const CONTEXT = { usePreBuiltImages: 'true', imageTag: 'v1.2.3' };

function values(template: Template, name: string): string[] {
  return Object.values(template.findResources('AWS::ECS::TaskDefinition')).flatMap((def: any) =>
    def.Properties.ContainerDefinitions.flatMap((container: any) =>
      (container.Environment ?? []).filter((e: any) => e.Name === name).map((e: any) => e.Value)
    )
  );
}

describe('joint channels', () => {
  it('is on in both cdk.json profiles', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../cdk.json'), 'utf8'));
    for (const env of ['dev-test', 'prod']) {
      expect(cdkJson.context[env].app.jointChannels).toEqual({ enabled: true, reminderDays: [14, 3] });
    }
  });

  for (const envType of ['dev-test', 'prod'] as const) {
    it(`reaches both tasks in ${envType}, and --context jointChannelsEnabled=false switches both off`, () => {
      const on = synthTemplate(envType, CONTEXT).template;
      expect(values(on, 'JOINT_CHANNELS_ENABLED')).toEqual(['true', 'true']);
      expect(values(on, 'JOINT_CHANNEL_REMINDER_DAYS')).toEqual(['14,3', '14,3']);
      const off = synthTemplate(envType, { ...CONTEXT, jointChannelsEnabled: 'false' }).template;
      expect(values(off, 'JOINT_CHANNELS_ENABLED')).toEqual(['false', 'false']);
    });
  }

  it('names the key that is missing or invalid', () => {
    expect(() => jointChannelEnvironment(undefined)).toThrow('app.jointChannels is missing');
    expect(() => jointChannelEnvironment({ enabled: true, reminderDays: [] })).toThrow('app.jointChannels.reminderDays');
  });
});
