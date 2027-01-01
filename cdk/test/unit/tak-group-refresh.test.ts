import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { synthTemplate } from '../__helpers__/synth';
import { takGroupRefreshEnvironment } from '../../lib/utils/tak-group-refresh';

/** The delayed TAK Server group refresh (app.takGroupRefreshDelaySeconds): only the sync worker gets it. */
const CONTEXT = { usePreBuiltImages: 'true', imageTag: 'v1.2.3' };

function delays(template: Template): string[] {
  return Object.values(template.findResources('AWS::ECS::TaskDefinition')).flatMap((def: any) =>
    def.Properties.ContainerDefinitions.flatMap((container: any) =>
      (container.Environment ?? []).filter((e: any) => e.Name === 'TAK_GROUP_REFRESH_DELAY_SECONDS').map((e: any) => e.Value)
    )
  );
}

describe('takGroupRefreshDelaySeconds', () => {
  it('is set in both cdk.json profiles', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../cdk.json'), 'utf8'));
    for (const env of ['dev-test', 'prod']) {
      expect(cdkJson.context[env].app.takGroupRefreshDelaySeconds).toBe(360);
    }
  });

  for (const envType of ['dev-test', 'prod'] as const) {
    it(`reaches one container in ${envType}`, () => {
      const { template } = synthTemplate(envType, CONTEXT);
      expect(delays(template)).toEqual(['360']);
    });

    it(`is left out in ${envType} with --context takGroupRefreshDelaySeconds=0`, () => {
      const { template } = synthTemplate(envType, { ...CONTEXT, takGroupRefreshDelaySeconds: '0' });
      expect(delays(template)).toEqual([]);
    });
  }

  it('names the key when it is missing or invalid', () => {
    expect(() => takGroupRefreshEnvironment(undefined)).toThrow('app.takGroupRefreshDelaySeconds is missing');
    expect(() => takGroupRefreshEnvironment(-1)).toThrow('app.takGroupRefreshDelaySeconds');
    expect(() => takGroupRefreshEnvironment(1.5)).toThrow('app.takGroupRefreshDelaySeconds');
  });
});
