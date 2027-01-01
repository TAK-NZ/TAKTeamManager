/** What a WAF rule does with a request it matches: `count` only measures it, `block` answers 403 at the load balancer. */
export type WafAction = 'count' | 'block';
/** A per-source-IP rate limit on one part of the application. */
export interface WafRateLimit {
  /** Requests per source IP in a 5-minute window. 10 to 2000000000. */
  requestsPer5Minutes?: number;
  action?: WafAction;
}
/**
 * Configuration interface for the TAK Team Manager stack.
 *
 * Mirrors the per-environment block in `cdk.json`'s `context` (the `dev-test`
 * and `prod` objects) one-to-one, so the stack consumes it directly with no
 * transformation — the same pattern base-infra / auth-infra / CloudTAK use.
 */
export interface ContextEnvironmentConfig {
  /** Env label used in stack/export names, e.g. "Dev" / "Prod". */
  stackName: string;
  /**
   * Documented default zone for this profile, e.g. "dev.tak.nz". NOTE: the
   * stack does NOT build URLs from this — the hosted-zone name is imported
   * from base-infra (`HOSTED_ZONE_NAME`) so it always matches the deployed
   * account's zone. Kept for documentation and as an overridable context key;
   * the imported value is the source of truth for the ALB record, cert, and
   * the app's public URL.
   */
  r53ZoneName: string;
  /** Sub-domain label for this app's ALB record, e.g. "team" -> team.<zone>. */
  hostname: string;

  database: {
    /** "db.serverless" for Aurora Serverless v2, else a provisioned class. */
    instanceClass: string;
    /** Total cluster instances (1 writer + N-1 readers). */
    instanceCount: number;
    /** Aurora Postgres engine version, e.g. "17.4". */
    engineVersion: string;
    /** Reserved for future storage tuning (Aurora ignores these). */
    allocatedStorage?: number;
    maxAllocatedStorage?: number;
    enablePerformanceInsights: boolean;
    /** Enhanced-monitoring interval in seconds (0 disables). */
    monitoringInterval: number;
    backupRetentionDays: number;
    deleteProtection: boolean;
  };

  ecs: {
    taskCpu: number;
    taskMemory: number;
    desiredCount: number;
    enableEcsExec: boolean;
    /**
     * CPU architecture of the Fargate tasks (app + sync worker) and of the image
     * they run. Optional; unset means `ARM64` (Graviton). `X86_64` is the
     * rollback. The image build workflows read the same key from cdk.json, so
     * the image and the task definitions always agree.
     */
    cpuArchitecture?: 'ARM64' | 'X86_64';
  };

  app: {
    /**
     * When true, the stack imports the TAK Server integration exports from
     * tak-infra and wires TAK_SERVER_URL / TAK_SERVER_ENROLLMENT_URL / the
     * admin cert. When false, none of those are imported and device
     * management stays off.
     */
    deviceManagementEnabled: boolean;
    /**
     * When true, the task role is granted read on the base-infra map-downloads
     * bucket and OFFLINE_MAPS_S3_BUCKET is injected. (The app's own
     * OFFLINE_MAPS_ENABLED flag still lives in the Part-2 S3 config file.)
     */
    offlineMapsEnabled: boolean;
    /**
     * When true, the stack imports CloudTAK's session manager token secret (CloudTAK exports it as
     * `TAK-<stack>-CloudTAK-SessionManagerTokenSecretArn` when its `cloudtak.sessionManagerEnabled` is on) and
     * injects it as CLOUDTAK_SESSIONS_TOKEN with CLOUDTAK_SESSIONS_ENABLED=true, so My Devices can list and end the
     * caller's CloudTAK login sessions. CloudTAK's stack must be deployed with the export first, or this stack's
     * deploy fails on the missing export. CLOUDTAK_URL still comes from the Part-2 S3 config file. Unset means off.
     */
    cloudtakSessionsEnabled?: boolean;
    /**
     * Seconds the sync worker waits after a membership change before asking TAK Server to re-read it, so connected
     * clients get their new channels. Longer than the 5 minute refresh of Authentik's LDAP outpost. 0 switches it off.
     * Required with device management on (`lib/utils/tak-group-refresh.ts`).
     */
    takGroupRefreshDelaySeconds?: number;
    /**
     * Reminding, then suspending, accounts with no recent activity. `enabled` arms the reminder emails and the
     * suspension together; `--context inactivitySuspensionEnabled=true` switches it on for one deploy. The report of
     * who is due works either way. Every value is required (`lib/utils/inactivity.ts`).
     */
    inactivitySuspension: {
      enabled: boolean;
      /** Days without activity before an ordinary user is suspended. */
      suspendAfterDays: number;
      /** The same for team admins and Global Managers. */
      adminSuspendAfterDays: number;
      /** How many days before the suspension date each reminder is sent. */
      reminderDays: number[];
    };
    /**
     * Joint channels: private, time-limited channels shared between organisations. Every value is required
     * (`lib/utils/joint-channels.ts`).
     */
    jointChannels: {
      /** On in both cdk.json profiles; `--context jointChannelsEnabled=false` switches it off for one deploy. */
      enabled: boolean;
      /** How many days before a joint channel's end date its organisations' admins are reminded. */
      reminderDays: number[];
    };
    /**
     * Overseas deployment channels (the Deployments page and their Authentik groups). On in both
     * cdk.json profiles; `--context deploymentChannelsEnabled=false` switches it off for one deploy. Every value is required
     * (`lib/utils/deployments.ts`).
     */
    deploymentChannels: {
      enabled: boolean;
      /** How many days before its end date on a temporary deployment an organisation is reminded. */
      reminderDays: number[];
      /** How often each organisation on a standing channel is asked to look over its people. */
      reviewIntervalDays: number;
    };
  };

  /**
   * AWS WAF web ACL on the load balancer. Optional: without it, or with `enabled: false`, no web ACL is created. Every
   * rule can run as `count` first and be switched to `block` after reading the metrics and logs, see docs/WAF.md. A rule
   * not set here defaults to `count`.
   */
  waf?: {
    enabled: boolean;
    /** Per-source-IP rate limits, each on its own part of the application. */
    rateLimit?: {
      /** The sign-in flow: /api/auth/login, /sso, /silent, /callback. Defaults to 100 per 5 minutes and `count`. */
      auth?: WafRateLimit;
      /** The public sign-up routes: /api/requests/ and /api/org-interest. Defaults to 100 per 5 minutes and `count`. */
      signup?: WafRateLimit;
      /** The whole API, /api/. Defaults to 2000 per 5 minutes and `count`. */
      api?: WafRateLimit;
    };
    /** AWS managed rule group: known bad inputs (Log4j, exploitable paths, bad host headers). Defaults to `count`. */
    knownBadInputs?: WafAction;
    /** AWS managed IP reputation list. Defaults to `count`. */
    ipReputation?: WafAction;
    /**
     * AWS managed core rule set. Reads the HTML administrators save (email templates, the sign-up footer) as cross-site
     * scripting and limits body size to 8 KB, so watch it before blocking. Defaults to `count`.
     */
    commonRuleSet?: WafAction;
    /** AWS managed SQL injection rule set. Defaults to `count`. */
    sqli?: WafAction;
    /** Retention in days of the CloudWatch log group that holds matched requests. Defaults to 30. */
    logRetentionDays?: number;
  };
  general: {
    /** "DESTROY" or "RETAIN". */
    removalPolicy: string;
    enableDetailedLogging: boolean;
    enableContainerInsights: boolean;
  };
}
