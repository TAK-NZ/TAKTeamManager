# AWS WAF on the load balancer

The stack can attach an AWS WAF web ACL (`tak-<stack>-teammgr`) to the public Application Load Balancer. It is configured
by the `waf` block in `cdk/cdk.json` (see [PARAMETERS.md](PARAMETERS.md#cdk-context-reference)) and implemented in
`cdk/lib/constructs/waf.ts`.

## Rules

Evaluated in this order. Everything not blocked is allowed. A blocked request gets an HTTP 403 from the load balancer and never
reaches a task.

| Rule | Priority | What it matches | Action in `cdk.json` (both profiles) |
|---|---|---|---|
| `RateLimitAuthFlow` | 10 | More than 100 requests in 5 minutes from one source IP to the sign-in flow: `/api/auth/login`, `/sso`, `/silent` (and its callback) and `/callback` | `block` |
| `RateLimitSignup` | 20 | More than 100 requests in 5 minutes from one source IP to `/api/requests/` or `/api/org-interest` (the sign-up routes anyone can reach) | `block` |
| `RateLimitApi` | 30 | More than 2000 requests in 5 minutes from one source IP to `/api/` | `block` |
| `AWSManagedRulesKnownBadInputsRuleSet` | 40 | Known exploit patterns (Log4j, exploitable paths, bad host headers) | `block` |
| `AWSManagedRulesAmazonIpReputationList` | 50 | Source IPs on the AWS managed reputation list | `block` |
| `AWSManagedRulesCommonRuleSet` | 60 | The AWS core rule set (cross-site scripting, bad bodies, size limits) | `count` |
| `AWSManagedRulesSQLiRuleSet` | 70 | SQL injection patterns | `count` |

The code default for a rule that is not set in `cdk.json` is `count`: nothing blocks until it has been measured.

### Why the rate limits sit where they do

The application has its own per-IP limits (`server/middleware/rateLimiters.js`: 20 requests in 15 minutes on the sign-in flow,
the same on the sign-up routes, 1000 in 15 minutes for everything). The WAF limits are set ABOVE those for the same routes, so
a legitimate person is never stopped by the WAF first. What they add is that a flood is refused at the load balancer, before it
costs a task's CPU or a database connection. WAF counts the real connection address, which a client cannot forge.

`/api/auth/me` (called on every page load) and `/api/auth/logout` are not in the sign-in rule.

Paths are URL-decoded and normalised before they are matched, so `..` or `%2e%2e` cannot be used to step around a rule's scope.

### Why the core rule set and SQL injection count

Administrators legitimately save HTML (the email templates and the sign-up page footer), and the core rule set reads HTML as
cross-site scripting. It also limits a request body to 8 KB. Block either only after reading what they matched (below), and
add exclusions for what is legitimate.

### Why there is no CAPTCHA behind the sign-up rule

The sign-up page no longer loads Google reCAPTCHA. The sign-up routes are held by the application's per-IP and per-email
limits, email verification, an administrator's approval of every request, and now `RateLimitSignup`.

## Logs and metrics

- **Metrics** (CloudWatch namespace `AWS/WAFV2`, dimension `Rule`): `Tak<Stack>TeamMgr` followed by `RateLimitAuthFlow`,
  `RateLimitSignup`, `RateLimitApi`, `KnownBadInputs`, `IpReputation`, `CommonRuleSet` or `SqlInjection`, and `Tak<Stack>TeamMgrWebAcl`
  for the whole ACL. `<Stack>` is the stack name without non-alphanumeric characters, for example `Dev`.
- **Logs**: only requests that matched a rule with a `count` or `block` action go to the log group
  `aws-waf-logs-tak-<stack>-teammgr` (30 days on dev-test, 90 on prod). The query string and the `cookie` and `authorization`
  headers are redacted: the sign-up link carries a token in the query string.

Example Logs Insights query to see what the core rule set matched (not yet run against real traffic):

```
fields @timestamp, httpRequest.clientIp as sourceIp, httpRequest.uri as uri, nonTerminatingMatchingRules.0.ruleMatchDetails.0.conditionType as condition
| filter @message like /AWSManagedRulesCommonRuleSet/
| stats count(*) as requests by uri, condition
| sort requests desc
```

## Changing a rule

Edit the action in `cdk.json` and deploy, or override for one deploy:

- `--context wafMode=count` puts every rule in measure-only mode (for example while a false positive is investigated).
  `--context wafMode=block` makes every rule block, including the two that count in `cdk.json`.
- `--context wafEnabled=false` leaves out the web ACL, its association and the log group.

To move the core rule set or SQL injection to `block`: watch the metric and the log through a normal working week, including an
administrator saving an email template and a CSV import; add a rule exclusion for anything legitimate that matched; set the
action to `block`; deploy. To roll back, set it to `count` again.

## Deploying

The deploying role needs the `wafv2:*` actions for this web ACL and `logs:PutResourcePolicy`: WAF adds the CloudWatch Logs
resource policy that lets it deliver, and the log group name must start with `aws-waf-logs-`. If the first deploy fails on the
web ACL or its logging configuration, check the role's permissions first.

AWS charges for the web ACL, for each rule and for the requests it inspects; check AWS's current WAF pricing before
switching it on in a new account.
