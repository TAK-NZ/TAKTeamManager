import { App } from 'aws-cdk-lib';
import { ContextEnvironmentConfig, WafAction } from '../stack-config';
import { resolveCpuArchitecture } from './cpu-architecture';

/**
 * Reads a boolean CLI/context override, treating ONLY the exact string
 * `'true'` (or a real boolean `true`) as true — matching the strict
 * boolean-env convention used across the TAK-NZ stacks.
 */
function contextBoolean(app: App, key: string, fallback: boolean): boolean {
  const raw = app.node.tryGetContext(key);
  if (raw === undefined || raw === null) return fallback;
  return raw === true || raw === 'true';
}

function contextNumber(app: App, key: string, fallback: number): number {
  const raw = app.node.tryGetContext(key);
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isNaN(n) ? fallback : n;
}

function contextString(app: App, key: string, fallback: string): string {
  const raw = app.node.tryGetContext(key);
  return raw !== undefined && raw !== null && raw !== '' ? String(raw) : fallback;
}

/**
 * `--context wafEnabled=true|false` switches the web ACL on or off. `--context wafMode=count|block` sets EVERY rule's action
 * to that (a way to put the whole ACL in measure-only mode while something is investigated, or to try block on a profile
 * that counts), leaving each rate limit's number as it is. Unset leaves cdk.json as it is.
 */
function applyWafOverrides(
  app: App,
  waf: ContextEnvironmentConfig['waf']
): ContextEnvironmentConfig['waf'] {
  const enabled = contextBoolean(app, 'wafEnabled', waf?.enabled ?? false);
  const mode = contextString(app, 'wafMode', '');
  if (mode !== '' && mode !== 'count' && mode !== 'block') {
    throw new Error(`wafMode must be 'count' or 'block', got '${mode}'`);
  }
  if (!waf && !enabled) return undefined;
  const base = waf ?? { enabled };
  if (mode === '') return { ...base, enabled };
  const action = mode as WafAction;
  return {
    ...base,
    enabled,
    knownBadInputs: action,
    ipReputation: action,
    commonRuleSet: action,
    sqli: action,
    rateLimit: {
      auth: { ...base.rateLimit?.auth, action },
      signup: { ...base.rateLimit?.signup, action },
      api: { ...base.rateLimit?.api, action }
    }
  };
}
/**
 * Applies flat `--context key=value` CLI overrides on top of the cdk.json
 * environment block, so any single value can be overridden without editing
 * cdk.json. The flat keys are deliberately distinct from the nested JSON
 * structure (e.g. `--context taskCpu=1024` overrides `ecs.taskCpu`).
 *
 * Mirrors auth-infra / CloudTAK's `applyContextOverrides`.
 */
export function applyContextOverrides(
  app: App,
  baseConfig: ContextEnvironmentConfig
): ContextEnvironmentConfig {
  return {
    ...baseConfig,
    stackName: contextString(app, 'stackName', baseConfig.stackName),
    r53ZoneName: contextString(app, 'r53ZoneName', baseConfig.r53ZoneName),
    hostname: contextString(app, 'hostname', baseConfig.hostname),
    database: {
      ...baseConfig.database,
      instanceClass: contextString(app, 'instanceClass', baseConfig.database.instanceClass),
      instanceCount: contextNumber(app, 'instanceCount', baseConfig.database.instanceCount),
      engineVersion: contextString(app, 'engineVersion', baseConfig.database.engineVersion),
      enablePerformanceInsights: contextBoolean(app, 'enablePerformanceInsights', baseConfig.database.enablePerformanceInsights),
      monitoringInterval: contextNumber(app, 'monitoringInterval', baseConfig.database.monitoringInterval),
      backupRetentionDays: contextNumber(app, 'backupRetentionDays', baseConfig.database.backupRetentionDays),
      deleteProtection: contextBoolean(app, 'deleteProtection', baseConfig.database.deleteProtection)
    },
    ecs: {
      ...baseConfig.ecs,
      taskCpu: contextNumber(app, 'taskCpu', baseConfig.ecs.taskCpu),
      taskMemory: contextNumber(app, 'taskMemory', baseConfig.ecs.taskMemory),
      desiredCount: contextNumber(app, 'desiredCount', baseConfig.ecs.desiredCount),
      enableEcsExec: contextBoolean(app, 'enableEcsExec', baseConfig.ecs.enableEcsExec),
      // Validated: an unknown value throws rather than silently falling back.
      cpuArchitecture: resolveCpuArchitecture(contextString(app, 'cpuArchitecture', baseConfig.ecs.cpuArchitecture ?? ''))
    },
    app: {
      ...baseConfig.app,
      deviceManagementEnabled: contextBoolean(app, 'deviceManagementEnabled', baseConfig.app.deviceManagementEnabled),
      offlineMapsEnabled: contextBoolean(app, 'offlineMapsEnabled', baseConfig.app.offlineMapsEnabled),
      cloudtakSessionsEnabled: contextBoolean(app, 'cloudtakSessionsEnabled', baseConfig.app.cloudtakSessionsEnabled ?? false),
      takGroupRefreshDelaySeconds: contextNumber(app, 'takGroupRefreshDelaySeconds', baseConfig.app.takGroupRefreshDelaySeconds as number),
      inactivitySuspension: {
        ...baseConfig.app.inactivitySuspension,
        enabled: contextBoolean(app, 'inactivitySuspensionEnabled', baseConfig.app.inactivitySuspension?.enabled ?? false)
      },
      jointChannels: {
        ...baseConfig.app.jointChannels,
        enabled: contextBoolean(app, 'jointChannelsEnabled', baseConfig.app.jointChannels?.enabled ?? false)
      },
      deploymentChannels: {
        ...baseConfig.app.deploymentChannels,
        enabled: contextBoolean(app, 'deploymentChannelsEnabled', baseConfig.app.deploymentChannels?.enabled ?? false)
      }
    },
    waf: applyWafOverrides(app, baseConfig.waf),
    general: {
      ...baseConfig.general,
      removalPolicy: contextString(app, 'removalPolicy', baseConfig.general.removalPolicy),
      enableDetailedLogging: contextBoolean(app, 'enableDetailedLogging', baseConfig.general.enableDetailedLogging),
      enableContainerInsights: contextBoolean(app, 'enableContainerInsights', baseConfig.general.enableContainerInsights)
    }
  };
}
