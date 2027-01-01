/**
 * The environment variable for the delayed TAK Server group refresh, from `app.takGroupRefreshDelaySeconds` in cdk.json.
 * Only the sync worker needs it, and only with device management on (it holds the TAK Server credential). The value is
 * required: a missing or invalid one fails the synth naming it. 0 switches the refresh off.
 */
export function takGroupRefreshEnvironment(delaySeconds: number | undefined): Record<string, string> {
  const key = 'app.takGroupRefreshDelaySeconds';
  if (delaySeconds === undefined) throw new Error(`${key} is missing in cdk.json`);
  if (!Number.isInteger(delaySeconds) || delaySeconds < 0) {
    throw new Error(`${key} must be a whole number of seconds, or 0 to switch the refresh off, in cdk.json`);
  }
  return delaySeconds === 0 ? {} : { TAK_GROUP_REFRESH_DELAY_SECONDS: String(delaySeconds) };
}
