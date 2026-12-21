/**
 * AWS WAF web ACL on the public load balancer.
 *
 * Checks what the stack actually synthesizes: the rules and their order, the action of each (from cdk.json, with
 * `--context` overrides), the path each rate limit is scoped to, the association with the ALB, and the logging (matched
 * requests only, with the query string and the credentials redacted).
 */
import { synthTemplate } from '../__helpers__/synth';
import { validateWafConfig, WAF_DEFAULTS } from '../../lib/constructs/waf';
import { applyContextOverrides } from '../../lib/utils/context-overrides';
import * as cdk from 'aws-cdk-lib';
type Rule = {
  Name: string;
  Priority: number;
  Action?: Record<string, unknown>;
  OverrideAction?: Record<string, unknown>;
  Statement: Record<string, any>;
  VisibilityConfig: { MetricName: string };
};
function webAcl(envType: 'dev-test' | 'prod', context: Record<string, unknown> = {}) {
  const { template } = synthTemplate(envType, context);
  const acls = Object.values(template.findResources('AWS::WAFv2::WebACL')) as Array<{ Properties: Record<string, any> }>;
  return { template, acl: acls[0]?.Properties, count: acls.length, rules: (acls[0]?.Properties.Rules ?? []) as Rule[] };
}
const byName = (rules: Rule[], name: string) => {
  const rule = rules.find((r) => r.Name === name);
  if (!rule) throw new Error(`no rule ${name}`);
  return rule;
};
const actionOf = (rule: Rule) => Object.keys(rule.Action ?? rule.OverrideAction ?? {})[0];
const scopedPaths = (rule: Rule): string[] => {
  const scope = rule.Statement.RateBasedStatement.ScopeDownStatement;
  const matches = scope.OrStatement ? scope.OrStatement.Statements : [scope];
  return matches.map((m: any) => m.ByteMatchStatement.SearchString);
};
describe.each(['dev-test', 'prod'] as const)('web ACL (%s)', (envType) => {
  const { template, acl, count, rules } = webAcl(envType);
  test('exactly one regional web ACL that allows by default and names the stack', () => {
    expect(count).toBe(1);
    expect(acl.Scope).toBe('REGIONAL');
    expect(acl.DefaultAction).toEqual({ Allow: {} });
    expect(acl.Name).toBe(`tak-${envType === 'prod' ? 'prod' : 'dev'}-teammgr`);
  });
  test('seven rules, in this order, with unique priorities and metric names', () => {
    expect(rules.map((r) => r.Name)).toEqual([
      'RateLimitAuthFlow',
      'RateLimitSignup',
      'RateLimitApi',
      'AWSManagedRulesKnownBadInputsRuleSet',
      'AWSManagedRulesAmazonIpReputationList',
      'AWSManagedRulesCommonRuleSet',
      'AWSManagedRulesSQLiRuleSet'
    ]);
    const priorities = rules.map((r) => r.Priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => a - b));
    expect(new Set(priorities).size).toBe(rules.length);
    const metrics = [...rules.map((r) => r.VisibilityConfig.MetricName), acl.VisibilityConfig.MetricName];
    expect(new Set(metrics).size).toBe(metrics.length);
  });
  test('actions come from cdk.json: rate limits, known bad inputs and IP reputation block; core and SQL injection count', () => {
    expect(actionOf(byName(rules, 'RateLimitAuthFlow'))).toBe('Block');
    expect(actionOf(byName(rules, 'RateLimitSignup'))).toBe('Block');
    expect(actionOf(byName(rules, 'RateLimitApi'))).toBe('Block');
    // a managed group keeps its own action (block) with `none`, and only counts with `count`
    expect(actionOf(byName(rules, 'AWSManagedRulesKnownBadInputsRuleSet'))).toBe('None');
    expect(actionOf(byName(rules, 'AWSManagedRulesAmazonIpReputationList'))).toBe('None');
    expect(actionOf(byName(rules, 'AWSManagedRulesCommonRuleSet'))).toBe('Count');
    expect(actionOf(byName(rules, 'AWSManagedRulesSQLiRuleSet'))).toBe('Count');
  });
  test('each rate limit is per source IP over 5 minutes, scoped to its own part of the application', () => {
    for (const [name, limit] of [['RateLimitAuthFlow', 100], ['RateLimitSignup', 100], ['RateLimitApi', 2000]] as const) {
      const statement = byName(rules, name).Statement.RateBasedStatement;
      expect(statement.AggregateKeyType).toBe('IP');
      expect(statement.EvaluationWindowSec).toBe(300);
      expect(statement.Limit).toBe(limit);
    }
    expect(scopedPaths(byName(rules, 'RateLimitAuthFlow')).sort()).toEqual(['/api/auth/callback', '/api/auth/login', '/api/auth/silent', '/api/auth/sso']);
    expect(scopedPaths(byName(rules, 'RateLimitSignup')).sort()).toEqual(['/api/org-interest', '/api/requests/']);
    expect(scopedPaths(byName(rules, 'RateLimitApi'))).toEqual(['/api/']);
  });
  test('the sign-in limit leaves /api/auth/me and /logout alone (the page calls /me on every load)', () => {
    const paths = scopedPaths(byName(rules, 'RateLimitAuthFlow'));
    expect(paths.some((p) => '/api/auth/me'.startsWith(p))).toBe(false);
    expect(paths.some((p) => '/api/auth/logout'.startsWith(p))).toBe(false);
  });
  test('paths are URL-decoded and normalised before they are matched, so ../ and %2e%2e cannot step around a scope', () => {
    for (const name of ['RateLimitAuthFlow', 'RateLimitSignup', 'RateLimitApi']) {
      const scope = byName(rules, name).Statement.RateBasedStatement.ScopeDownStatement;
      const matches = scope.OrStatement ? scope.OrStatement.Statements : [scope];
      for (const m of matches) {
        expect(m.ByteMatchStatement.TextTransformations.map((t: any) => t.Type)).toEqual(['URL_DECODE', 'NORMALIZE_PATH']);
        expect(m.ByteMatchStatement.PositionalConstraint).toBe('STARTS_WITH');
        expect(m.ByteMatchStatement.FieldToMatch).toEqual({ UriPath: {} });
      }
    }
  });
  test('the four managed groups are the AWS ones', () => {
    const groups = rules.filter((r) => r.Statement.ManagedRuleGroupStatement).map((r) => [r.Statement.ManagedRuleGroupStatement.VendorName, r.Statement.ManagedRuleGroupStatement.Name]);
    expect(groups).toEqual([
      ['AWS', 'AWSManagedRulesKnownBadInputsRuleSet'],
      ['AWS', 'AWSManagedRulesAmazonIpReputationList'],
      ['AWS', 'AWSManagedRulesCommonRuleSet'],
      ['AWS', 'AWSManagedRulesSQLiRuleSet']
    ]);
  });
  test('the web ACL is attached to the load balancer', () => {
    const associations = Object.values(template.findResources('AWS::WAFv2::WebACLAssociation')) as Array<{ Properties: any }>;
    expect(associations).toHaveLength(1);
    const albs = template.findResources('AWS::ElasticLoadBalancingV2::LoadBalancer');
    const albId = Object.keys(albs)[0];
    expect(JSON.stringify(associations[0].Properties.ResourceArn)).toContain(albId);
    expect(JSON.stringify(associations[0].Properties.WebACLArn)).toContain('Arn');
  });
  test('only matched requests are logged, with the query string, cookie and authorization redacted', () => {
    const configs = Object.values(template.findResources('AWS::WAFv2::LoggingConfiguration')) as Array<{ Properties: any }>;
    expect(configs).toHaveLength(1);
    const { RedactedFields, LoggingFilter } = configs[0].Properties;
    expect(RedactedFields).toEqual([{ QueryString: {} }, { SingleHeader: { Name: 'cookie' } }, { SingleHeader: { Name: 'authorization' } }]);
    expect(LoggingFilter.DefaultBehavior).toBe('DROP');
    expect(LoggingFilter.Filters[0].Behavior).toBe('KEEP');
    expect(LoggingFilter.Filters[0].Conditions).toEqual([{ ActionCondition: { Action: 'BLOCK' } }, { ActionCondition: { Action: 'COUNT' } }]);
  });
  test('the log group starts with aws-waf-logs- (a WAF requirement) and keeps logs 30 days on dev-test, 90 on prod', () => {
    const groups = Object.values(template.findResources('AWS::Logs::LogGroup')) as Array<{ Properties: any }>;
    const wafGroup = groups.find((g) => String(g.Properties.LogGroupName).startsWith('aws-waf-logs-'));
    expect(wafGroup).toBeDefined();
    expect(wafGroup!.Properties.LogGroupName).toBe(`aws-waf-logs-${acl.Name}`);
    expect(wafGroup!.Properties.RetentionInDays).toBe(envType === 'prod' ? 90 : 30);
  });
  test('the ACL ARN is an export of the stack', () => {
    const outputs = template.toJSON().Outputs as Record<string, any>;
    expect(outputs.WafWebAclArnOutput).toBeDefined();
  });
});
describe('overrides', () => {
  test('wafEnabled=false leaves the stack without a web ACL, an association, logging or the output', () => {
    const { template, count } = webAcl('dev-test', { wafEnabled: 'false' });
    expect(count).toBe(0);
    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 0);
    template.resourceCountIs('AWS::WAFv2::LoggingConfiguration', 0);
    expect((template.toJSON().Outputs ?? {}).WafWebAclArnOutput).toBeUndefined();
  });
  test('wafMode=count puts every rule in measure-only mode and keeps the rate numbers', () => {
    const { rules } = webAcl('prod', { wafMode: 'count' });
    expect(rules.map(actionOf)).toEqual(['Count', 'Count', 'Count', 'Count', 'Count', 'Count', 'Count']);
    expect(byName(rules, 'RateLimitApi').Statement.RateBasedStatement.Limit).toBe(2000);
  });
  test('wafMode=block makes every rule block, including the two that count in cdk.json', () => {
    const { rules } = webAcl('dev-test', { wafMode: 'block' });
    expect(actionOf(byName(rules, 'AWSManagedRulesCommonRuleSet'))).toBe('None');
    expect(actionOf(byName(rules, 'AWSManagedRulesSQLiRuleSet'))).toBe('None');
    expect(actionOf(byName(rules, 'RateLimitSignup'))).toBe('Block');
  });
  test('an unknown wafMode fails the synth, naming the key', () => {
    expect(() => webAcl('dev-test', { wafMode: 'monitor' })).toThrow(/wafMode must be 'count' or 'block'/);
  });
  test('wafEnabled=true on a profile with no waf block creates the ACL with every rule counting (the code defaults)', () => {
    const base = JSON.parse(JSON.stringify(require('../../cdk.json').context['dev-test']));
    delete base.waf;
    const app = new cdk.App({ context: { wafEnabled: 'true' } });
    const config = applyContextOverrides(app, base);
    expect(config.waf).toEqual({ enabled: true });
    expect(WAF_DEFAULTS.rateLimit.api.action).toBe('count');
    expect(WAF_DEFAULTS.commonRuleSet).toBe('count');
  });
  test('with no waf block and no override there is no ACL', () => {
    const base = JSON.parse(JSON.stringify(require('../../cdk.json').context['dev-test']));
    delete base.waf;
    expect(applyContextOverrides(new cdk.App(), base).waf).toBeUndefined();
  });
});
describe('validateWafConfig', () => {
  test('accepts the cdk.json blocks', () => {
    const context = require('../../cdk.json').context;
    expect(() => validateWafConfig(context['dev-test'].waf)).not.toThrow();
    expect(() => validateWafConfig(context.prod.waf)).not.toThrow();
  });
  test.each([
    [{ enabled: true, knownBadInputs: 'monitor' }, /waf\.knownBadInputs must be 'count' or 'block'/],
    [{ enabled: true, ipReputation: 'off' }, /waf\.ipReputation/],
    [{ enabled: true, commonRuleSet: 1 }, /waf\.commonRuleSet/],
    [{ enabled: true, sqli: '' }, /waf\.sqli/],
    [{ enabled: true, rateLimit: { api: { action: 'drop' } } }, /waf\.rateLimit\.api\.action/],
    [{ enabled: true, rateLimit: { auth: { requestsPer5Minutes: 9 } } }, /waf\.rateLimit\.auth\.requestsPer5Minutes/],
    [{ enabled: true, rateLimit: { signup: { requestsPer5Minutes: 2000000001 } } }, /waf\.rateLimit\.signup\.requestsPer5Minutes/],
    [{ enabled: true, rateLimit: { api: { requestsPer5Minutes: 1.5 } } }, /waf\.rateLimit\.api\.requestsPer5Minutes/],
    [{ enabled: true, logRetentionDays: 31 }, /waf\.logRetentionDays/]
  ])('rejects %j', (waf, message) => {
    expect(() => validateWafConfig(waf as any)).toThrow(message);
  });
  test('does not look at a block that is switched off', () => {
    expect(() => validateWafConfig({ enabled: false, knownBadInputs: 'nonsense' } as any)).not.toThrow();
  });
  test('a bad value in cdk.json fails the synth, not the deploy', () => {
    const context = JSON.parse(JSON.stringify(require('../../cdk.json').context['dev-test']));
    context.waf.rateLimit.auth.requestsPer5Minutes = 5;
    expect(() => {
      const app = new cdk.App();
      const config = applyContextOverrides(app, context);
      const { TakTeamManagerStack } = require('../../lib/tak-team-manager-stack');
      new TakTeamManagerStack(app, 'TAK-Dev-TAKTeamManager', { environment: 'dev-test', envConfig: config, env: { account: '123456789012', region: 'ap-southeast-2' } });
    }).toThrow(/requestsPer5Minutes/);
  });
});
