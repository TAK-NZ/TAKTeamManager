import { ContextEnvironmentConfig } from '../stack-config';

/**
 * The environment variables for overseas deployment channels, from `app.deploymentChannels` in cdk.json. The app (the
 * Deployments page) and the sync worker (the Authentik groups) both need them. Every value is required: a missing or
 * invalid one fails the synth naming it.
 */
export function deploymentEnvironment(
  settings: ContextEnvironmentConfig['app']['deploymentChannels']
): Record<string, string> {
  const key = 'app.deploymentChannels';
  if (!settings) throw new Error(`${key} is missing in cdk.json`);
  const { enabled } = settings;
  if (typeof enabled !== 'boolean') throw new Error(`${key}.enabled must be true or false in cdk.json`);
  return {
    DEPLOYMENT_CHANNELS_ENABLED: String(enabled)
  };
}
