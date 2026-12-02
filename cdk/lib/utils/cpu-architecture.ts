/**
 * CPU architecture of the Fargate tasks and of the container image they run.
 *
 * ARM64 (Graviton) is the default. X86_64 stays available as a rollback: set
 * `ecs.cpuArchitecture` in cdk.json or pass `--context cpuArchitecture=X86_64`.
 * The image build workflows read the same cdk.json value
 * (scripts/github/resolve-arch.sh), so the image and the task definitions agree.
 * Keep the default here and the one in that script in step.
 */
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';

export type CpuArchitecture = 'ARM64' | 'X86_64';

export const DEFAULT_CPU_ARCHITECTURE: CpuArchitecture = 'ARM64';

/** Resolve a configured value (undefined or empty means the default) and reject anything else. */
export function resolveCpuArchitecture(value?: string | null): CpuArchitecture {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_CPU_ARCHITECTURE;
  }
  if (value === 'ARM64' || value === 'X86_64') {
    return value;
  }
  throw new Error(`Invalid cpuArchitecture: ${value}. Use ARM64 or X86_64`);
}

/** Runtime platform for a Fargate task definition. */
export function toRuntimePlatform(arch: CpuArchitecture): ecs.RuntimePlatform {
  return {
    cpuArchitecture: arch === 'ARM64' ? ecs.CpuArchitecture.ARM64 : ecs.CpuArchitecture.X86_64,
    operatingSystemFamily: ecs.OperatingSystemFamily.LINUX
  };
}

/** Platform for a DockerImageAsset built by CDK (used only without pre-built images). */
export function toAssetPlatform(arch: CpuArchitecture): ecrAssets.Platform {
  return arch === 'ARM64' ? ecrAssets.Platform.LINUX_ARM64 : ecrAssets.Platform.LINUX_AMD64;
}
