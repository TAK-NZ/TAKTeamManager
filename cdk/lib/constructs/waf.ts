/**
 * WAF construct: an AWS WAF web ACL on the public Application Load Balancer of TAK Team Manager.
 *
 * Every rule can run as COUNT (measure only) or BLOCK, set per rule in cdk.json, so a rule can be watched before it blocks
 * anything. The code default for a rule that is not set stays COUNT.
 *
 * Rules, in the order they are evaluated:
 *
 * 1. Three per-source-IP rate limits, each on its own part of the application, so a flood on one does not use up the
 *    others' budget and each limit can be as tight as that part allows:
 *      - the sign-in flow (`/api/auth/login`, `/sso`, `/silent` and its callback, `/callback`),
 *      - the public sign-up routes (`/api/requests/` and `/api/org-interest`, open to anyone, no CAPTCHA),
 *      - the whole API (`/api/`).
 *    WAF counts the real connection address, which a client cannot forge. The application has its own per-IP limits
 *    (server/middleware/rateLimiters.js); these sit in front of it and stop a flood before it reaches a task or the
 *    database, so each is set above the application's own limit for the same routes.
 * 2. AWS managed rule groups: known bad inputs, the IP reputation list, the core rule set and SQL injection. The core
 *    rule set and SQL injection default to COUNT in cdk.json: administrators legitimately save HTML (email templates, the
 *    sign-up page footer) and the core rule set reads that as cross-site scripting, so it needs watching, and exclusions
 *    where needed, before it blocks.
 *
 * Requests that match a COUNT or BLOCK rule are logged to CloudWatch Logs, with the query string and the cookie and
 * authorization headers redacted (the sign-up link carries a token in the query string).
 */
import { Construct } from 'constructs';
import {
  ArnFormat,
  RemovalPolicy,
  Stack,
  aws_elasticloadbalancingv2 as elbv2,
  aws_logs as logs,
  aws_wafv2 as wafv2
} from 'aws-cdk-lib';
import type { ContextEnvironmentConfig, WafAction, WafRateLimit } from '../stack-config';
export interface WafProps {
  /** Context-based environment configuration (direct from cdk.json) */
  envConfig: ContextEnvironmentConfig;
  /** The load balancer to protect */
  loadBalancer: elbv2.ApplicationLoadBalancer;
}
/** What a rule does when cdk.json does not say. Nothing blocks until it has been measured. */
export const WAF_DEFAULTS = {
  rateLimit: {
    auth: { requestsPer5Minutes: 100, action: 'count' as WafAction },
    signup: { requestsPer5Minutes: 100, action: 'count' as WafAction },
    api: { requestsPer5Minutes: 2000, action: 'count' as WafAction }
  },
  knownBadInputs: 'count' as WafAction,
  ipReputation: 'count' as WafAction,
  commonRuleSet: 'count' as WafAction,
  sqli: 'count' as WafAction,
  logRetentionDays: 30
};
export const WAF_ACTIONS: readonly WafAction[] = ['count', 'block'];
// AWS WAF rate-based rules accept 10 to 2,000,000,000 requests per evaluation window
const MIN_RATE_LIMIT = 10;
const MAX_RATE_LIMIT = 2000000000;
const VALID_LOG_RETENTION_DAYS = [1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653];
// The sign-in flow: the routes behind the application's `authFlowLimiter`. `/api/auth/me` and `/logout` are not part of it
const AUTH_FLOW_PATHS = ['/api/auth/login', '/api/auth/sso', '/api/auth/silent', '/api/auth/callback'];
// The routes anyone can reach without signing in, other than the sign-in flow (server/config/publicRoutes.js)
const SIGNUP_PATHS = ['/api/requests/', '/api/org-interest'];
const API_PATH = '/api/';
// Decode %2e%2e and similar, then resolve ../ and //, so a crafted path cannot slip past the prefix match
const PATH_TRANSFORMS: wafv2.CfnWebACL.TextTransformationProperty[] = [
  { priority: 0, type: 'URL_DECODE' },
  { priority: 1, type: 'NORMALIZE_PATH' }
];
/**
 * Rejects a `waf` block that would synthesize a wrong or failing web ACL. Called before anything is created, so a typo in
 * cdk.json fails the synth with the key named, not the deploy.
 */
export function validateWafConfig(waf: NonNullable<ContextEnvironmentConfig['waf']>): void {
  if (!waf.enabled) return;
  const checkAction = (key: string, value: unknown) => {
    if (value !== undefined && !WAF_ACTIONS.includes(value as WafAction)) {
      throw new Error(`waf.${key} must be 'count' or 'block', got '${String(value)}'`);
    }
  };
  checkAction('knownBadInputs', waf.knownBadInputs);
  checkAction('ipReputation', waf.ipReputation);
  checkAction('commonRuleSet', waf.commonRuleSet);
  checkAction('sqli', waf.sqli);
  for (const name of ['auth', 'signup', 'api'] as const) {
    const rule: WafRateLimit | undefined = waf.rateLimit?.[name];
    checkAction(`rateLimit.${name}.action`, rule?.action);
    const limit = rule?.requestsPer5Minutes;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < MIN_RATE_LIMIT || limit > MAX_RATE_LIMIT)) {
      throw new Error(`waf.rateLimit.${name}.requestsPer5Minutes must be an integer between ${MIN_RATE_LIMIT} and ${MAX_RATE_LIMIT}`);
    }
  }
  const retention = waf.logRetentionDays;
  if (retention !== undefined && !VALID_LOG_RETENTION_DAYS.includes(retention)) {
    throw new Error(`waf.logRetentionDays must be a CloudWatch Logs retention value (${VALID_LOG_RETENTION_DAYS.join(', ')})`);
  }
}
export class TeamManagerWaf extends Construct {
  public readonly webAcl: wafv2.CfnWebACL;
  public readonly logGroup: logs.LogGroup;
  constructor(scope: Construct, id: string, props: WafProps) {
    super(scope, id);
    const config = props.envConfig.waf;
    if (!config?.enabled) {
      throw new Error('TeamManagerWaf requires waf.enabled to be true');
    }
    validateWafConfig(config);
    const stackName = props.envConfig.stackName;
    const name = `tak-${stackName.toLowerCase()}-teammgr`;
    const metricPrefix = `Tak${stackName.replace(/[^A-Za-z0-9]/g, '')}TeamMgr`;
    const rate = (key: 'auth' | 'signup' | 'api') => ({
      limit: config.rateLimit?.[key]?.requestsPer5Minutes ?? WAF_DEFAULTS.rateLimit[key].requestsPer5Minutes,
      action: config.rateLimit?.[key]?.action ?? WAF_DEFAULTS.rateLimit[key].action
    });
    const visibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      sampledRequestsEnabled: true,
      metricName
    });
    const ruleAction = (action: WafAction): wafv2.CfnWebACL.RuleActionProperty =>
      action === 'block' ? { block: {} } : { count: {} };
    const pathStartsWith = (prefix: string): wafv2.CfnWebACL.StatementProperty => ({
      byteMatchStatement: {
        fieldToMatch: { uriPath: {} },
        positionalConstraint: 'STARTS_WITH',
        searchString: prefix,
        textTransformations: PATH_TRANSFORMS
      }
    });
    const anyPathStartsWith = (prefixes: string[]): wafv2.CfnWebACL.StatementProperty =>
      prefixes.length === 1
        ? pathStartsWith(prefixes[0])
        : { orStatement: { statements: prefixes.map(pathStartsWith) } };
    const rateRule = (
      ruleName: string,
      priority: number,
      prefixes: string[],
      settings: { limit: number; action: WafAction }
    ): wafv2.CfnWebACL.RuleProperty => ({
      name: ruleName,
      priority,
      action: ruleAction(settings.action),
      statement: {
        rateBasedStatement: {
          limit: settings.limit,
          evaluationWindowSec: 300,
          aggregateKeyType: 'IP',
          scopeDownStatement: anyPathStartsWith(prefixes)
        }
      },
      visibilityConfig: visibility(`${metricPrefix}${ruleName}`)
    });
    // Managed rule groups take an override: none keeps the group's own action (block), count only counts
    const managedRule = (
      groupName: string,
      priority: number,
      action: WafAction,
      metricName: string
    ): wafv2.CfnWebACL.RuleProperty => ({
      name: groupName,
      priority,
      overrideAction: action === 'block' ? { none: {} } : { count: {} },
      statement: { managedRuleGroupStatement: { vendorName: 'AWS', name: groupName } },
      visibilityConfig: visibility(`${metricPrefix}${metricName}`)
    });
    this.webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name,
      description: `TAK-${stackName}-TAKTeamManager: per-route rate limits and AWS managed rule groups`,
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: visibility(`${metricPrefix}WebAcl`),
      rules: [
        rateRule('RateLimitAuthFlow', 10, AUTH_FLOW_PATHS, rate('auth')),
        rateRule('RateLimitSignup', 20, SIGNUP_PATHS, rate('signup')),
        rateRule('RateLimitApi', 30, [API_PATH], rate('api')),
        managedRule('AWSManagedRulesKnownBadInputsRuleSet', 40, config.knownBadInputs ?? WAF_DEFAULTS.knownBadInputs, 'KnownBadInputs'),
        managedRule('AWSManagedRulesAmazonIpReputationList', 50, config.ipReputation ?? WAF_DEFAULTS.ipReputation, 'IpReputation'),
        managedRule('AWSManagedRulesCommonRuleSet', 60, config.commonRuleSet ?? WAF_DEFAULTS.commonRuleSet, 'CommonRuleSet'),
        managedRule('AWSManagedRulesSQLiRuleSet', 70, config.sqli ?? WAF_DEFAULTS.sqli, 'SqlInjection')
      ]
    });
    new wafv2.CfnWebACLAssociation(this, 'Association', {
      resourceArn: props.loadBalancer.loadBalancerArn,
      webAclArn: this.webAcl.attrArn
    });
    // Logging. The log group name must start with aws-waf-logs-. WAF adds the CloudWatch Logs resource policy that lets it
    // deliver, which needs logs:PutResourcePolicy for the deploying role.
    this.logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `aws-waf-logs-${name}`,
      retention: (config.logRetentionDays ?? WAF_DEFAULTS.logRetentionDays) as logs.RetentionDays,
      removalPolicy: props.envConfig.general.removalPolicy === 'RETAIN' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY
    });
    // WAF wants the log group ARN without the trailing ":*" that logGroupArn carries
    const logGroupArn = Stack.of(this).formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: this.logGroup.logGroupName,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME
    });
    const logging = new wafv2.CfnLoggingConfiguration(this, 'Logging', {
      resourceArn: this.webAcl.attrArn,
      logDestinationConfigs: [logGroupArn],
      redactedFields: [
        { queryString: {} },
        { singleHeader: { Name: 'cookie' } },
        { singleHeader: { Name: 'authorization' } }
      ],
      // Only log what a COUNT or BLOCK rule matched
      loggingFilter: {
        DefaultBehavior: 'DROP',
        Filters: [
          {
            Behavior: 'KEEP',
            Requirement: 'MEETS_ANY',
            Conditions: [{ ActionCondition: { Action: 'BLOCK' } }, { ActionCondition: { Action: 'COUNT' } }]
          }
        ]
      }
    });
    logging.node.addDependency(this.logGroup);
  }
}
