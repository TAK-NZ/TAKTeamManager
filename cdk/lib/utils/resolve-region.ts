/**
 * Resolves the AWS region a stack deploys into. No hardcoded fallback: a
 * silently-guessed region (the old behaviour defaulted to `ap-southeast-2`)
 * could deploy — or redeploy, or diff-and-change — the wrong stack in the
 * wrong region with no warning, if `CDK_DEFAULT_REGION` (normally resolved by
 * the CDK CLI from the AWS credential chain) and `--context tak-region` /
 * `tak-defaults.region` were both ever missing. `account`, right next to this
 * in `bin/cdk.ts`, already has no such fallback (an unresolved account is left
 * `undefined`); this closes the asymmetry rather than introducing a new rule.
 *
 * TM-06 (`TAK-NZ/nzism-ca`).
 */
export function resolveRegion(cdkDefaultRegion: string | undefined, contextRegion: string | undefined): string {
  const region = cdkDefaultRegion || contextRegion;
  if (!region) {
    throw new Error(`
❌ No AWS region could be resolved for this deployment.
Set it one of these ways:
  - have the AWS CLI/credential chain resolve a default region (CDK_DEFAULT_REGION), or
  - pass --context tak-region=<region>, or
  - set tak-defaults.region in cdk.json
`);
  }
  return region;
}
