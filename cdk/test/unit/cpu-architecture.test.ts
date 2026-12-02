import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { applyContextOverrides } from '../../lib/utils/context-overrides';
import { ContextEnvironmentConfig } from '../../lib/stack-config';
import { resolveCpuArchitecture } from '../../lib/utils/cpu-architecture';
import { synthTemplate } from '../__helpers__/synth';

/**
 * CPU architecture (Graviton) wiring. ARM64 is the default for the Fargate
 * tasks (app + sync worker) and for the image built for them; X86_64 is the
 * rollback. The image build workflows read the same cdk.json value, so these
 * tests also pin cdk.json to the default.
 */

function taskDefinitionPlatforms(template: Template): Array<{ CpuArchitecture?: string; OperatingSystemFamily?: string } | undefined> {
  const defs = template.findResources('AWS::ECS::TaskDefinition');
  return Object.values(defs).map(
    (d) => (d as { Properties: { RuntimePlatform?: { CpuArchitecture?: string; OperatingSystemFamily?: string } } }).Properties.RuntimePlatform
  );
}

describe('resolveCpuArchitecture', () => {
  it('defaults to ARM64 when unset or empty', () => {
    expect(resolveCpuArchitecture(undefined)).toBe('ARM64');
    expect(resolveCpuArchitecture(null)).toBe('ARM64');
    expect(resolveCpuArchitecture('')).toBe('ARM64');
  });

  it('accepts the two valid values', () => {
    expect(resolveCpuArchitecture('ARM64')).toBe('ARM64');
    expect(resolveCpuArchitecture('X86_64')).toBe('X86_64');
  });

  it('rejects anything else, including other casings', () => {
    expect(() => resolveCpuArchitecture('arm64')).toThrow(/Invalid cpuArchitecture/);
    expect(() => resolveCpuArchitecture('amd64')).toThrow(/Invalid cpuArchitecture/);
    expect(() => resolveCpuArchitecture('sparc')).toThrow(/Invalid cpuArchitecture/);
  });
});

describe('applyContextOverrides cpuArchitecture', () => {
  const base = {
    ecs: { taskCpu: 512, taskMemory: 1024, desiredCount: 1, enableEcsExec: true },
    database: {},
    app: {},
    general: {}
  } as unknown as ContextEnvironmentConfig;

  it('falls back to ARM64 when neither cdk.json nor context set it', () => {
    const result = applyContextOverrides(new cdk.App(), base);
    expect(result.ecs.cpuArchitecture).toBe('ARM64');
  });

  it('keeps the cdk.json value when no override is given', () => {
    const config = { ...base, ecs: { ...base.ecs, cpuArchitecture: 'X86_64' as const } };
    expect(applyContextOverrides(new cdk.App(), config).ecs.cpuArchitecture).toBe('X86_64');
  });

  it('lets --context cpuArchitecture override cdk.json', () => {
    const config = { ...base, ecs: { ...base.ecs, cpuArchitecture: 'ARM64' as const } };
    const app = new cdk.App({ context: { cpuArchitecture: 'X86_64' } });
    expect(applyContextOverrides(app, config).ecs.cpuArchitecture).toBe('X86_64');
  });

  it('rejects an invalid override', () => {
    const app = new cdk.App({ context: { cpuArchitecture: 'sparc' } });
    expect(() => applyContextOverrides(app, base)).toThrow(/Invalid cpuArchitecture/);
  });

  it('rejects an invalid cdk.json value', () => {
    const config = { ...base, ecs: { ...base.ecs, cpuArchitecture: 'sparc' as unknown as 'ARM64' } };
    expect(() => applyContextOverrides(new cdk.App(), config)).toThrow(/Invalid cpuArchitecture/);
  });
});

describe('cdk.json', () => {
  it('sets ecs.cpuArchitecture to ARM64 for both profiles (resolve-arch.sh reads the same key)', () => {
    const cdkJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../cdk.json'), 'utf8'));
    expect(cdkJson.context['dev-test'].ecs.cpuArchitecture).toBe('ARM64');
    expect(cdkJson.context.prod.ecs.cpuArchitecture).toBe('ARM64');
  });
});

describe('Fargate runtime platform', () => {
  for (const envType of ['dev-test', 'prod'] as const) {
    it(`${envType}: the app and the sync worker both run on ARM64 by default`, () => {
      const { template } = synthTemplate(envType, { usePreBuiltImages: 'true', imageTag: 'v1.2.3' });
      const platforms = taskDefinitionPlatforms(template);
      expect(platforms).toHaveLength(2);
      for (const p of platforms) {
        expect(p).toEqual({ CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' });
      }
    });
  }

  it('--context cpuArchitecture=X86_64 puts both task definitions on X86_64', () => {
    const { template } = synthTemplate('prod', {
      usePreBuiltImages: 'true',
      imageTag: 'v1.2.3',
      cpuArchitecture: 'X86_64'
    });
    const platforms = taskDefinitionPlatforms(template);
    expect(platforms).toHaveLength(2);
    for (const p of platforms) {
      expect(p).toEqual({ CpuArchitecture: 'X86_64', OperatingSystemFamily: 'LINUX' });
    }
  });
});

describe('locally built image platform', () => {
  /** The `platform` CDK recorded for the single Docker image asset in the synthesized assembly. */
  function assetPlatform(context: Record<string, unknown>): string | undefined {
    const { stack } = synthTemplate('dev-test', context);
    const assembly = cdk.Stage.of(stack)!.synth();
    const assetsJsonPath = path.join(assembly.directory, `${stack.artifactId}.assets.json`);
    const manifest = JSON.parse(fs.readFileSync(assetsJsonPath, 'utf8'));
    const images = Object.values(manifest.dockerImages ?? {}) as Array<{ source: { platform?: string } }>;
    expect(images).toHaveLength(1);
    return images[0].source.platform;
  }

  it('builds linux/arm64 by default', () => {
    expect(assetPlatform({})).toBe('linux/arm64');
  });

  it('builds linux/amd64 when cpuArchitecture is X86_64', () => {
    expect(assetPlatform({ cpuArchitecture: 'X86_64' })).toBe('linux/amd64');
  });
});
