import { Match } from 'aws-cdk-lib/assertions';
import { synthTemplate } from '../__helpers__/synth';

/**
 * Synth-smoke + behavioral template assertions for TakTeamManagerStack.
 *
 * These are deliberately NOT a full-template snapshot and NOT one assertion
 * per resource. They cover (a) the thing that actually breaks in practice — a
 * stack that no longer synthesizes — for every env/image combination, and (b)
 * a handful of BEHAVIORAL properties where an assertion is meaningful rather
 * than a restatement of the construct code: the prod database's safety shape,
 * the two feature-flag-gated wiring decisions, and the stack's exported output
 * names (a cross-stack contract other stacks import by name).
 */

describe('TakTeamManagerStack synth smoke', () => {
  it('synthesizes for dev-test (local Docker image path)', () => {
    expect(() => synthTemplate('dev-test')).not.toThrow();
  });

  it('synthesizes for dev-test with prebuilt ECR images', () => {
    expect(() => synthTemplate('dev-test', { usePreBuiltImages: 'true', imageTag: 'v1.2.3' })).not.toThrow();
  });

  it('synthesizes for prod (local Docker image path)', () => {
    expect(() => synthTemplate('prod')).not.toThrow();
  });

  it('synthesizes for prod with prebuilt ECR images', () => {
    expect(() => synthTemplate('prod', { usePreBuiltImages: 'true', imageTag: 'v1.2.3' })).not.toThrow();
  });

  it('always synthesizes one Aurora cluster, TWO ECS services (app + sync worker), and one ALB', () => {
    const { template } = synthTemplate('dev-test');
    template.resourceCountIs('AWS::RDS::DBCluster', 1);
    // Two services now: the web app AND the separate sync-worker service.
    template.resourceCountIs('AWS::ECS::Service', 2);
    // ...but still exactly ONE ALB — the worker serves no user traffic.
    template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
  });
});

describe('database safety shape (prod vs dev-test)', () => {
  it('prod runs 2 provisioned instances with deletion protection on', () => {
    const { template } = synthTemplate('prod');
    // instanceCount 2 -> writer + one reader.
    template.resourceCountIs('AWS::RDS::DBInstance', 2);
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      DeletionProtection: true
    });
  });

  it('dev-test runs a single serverless instance with deletion protection off', () => {
    const { template } = synthTemplate('dev-test');
    template.resourceCountIs('AWS::RDS::DBInstance', 1);
    template.hasResourceProperties('AWS::RDS::DBCluster', {
      DeletionProtection: false,
      // Serverless v2 capacity is only set on the serverless path.
      ServerlessV2ScalingConfiguration: Match.objectLike({
        MinCapacity: 0.5,
        MaxCapacity: 4
      })
    });
  });

  // The cdk.json engineVersion string must actually reach the rendered
  // template. This is the guard against the previous silent-fallback bug,
  // where a version the typed enum didn't expose (e.g. 18.4) quietly deployed
  // a hardcoded default instead. Both envs are pinned to 18.4.
  it.each([['dev-test'], ['prod']] as const)(
    '%s renders EngineVersion 18.4 from the configured engineVersion',
    (envType) => {
      const { template } = synthTemplate(envType);
      template.hasResourceProperties('AWS::RDS::DBCluster', {
        Engine: 'aurora-postgresql',
        EngineVersion: '18.4'
      });
    }
  );
});

describe('stack description', () => {
  // Sibling TAK.NZ stacks (e.g. CloudTAK) set a CloudFormation stack
  // Description; this stack previously omitted it. Assert it is present so it
  // shows up in the CloudFormation console alongside the other stacks.
  it.each([['dev-test'], ['prod']] as const)(
    '%s sets a CloudFormation stack Description',
    (envType) => {
      const { template } = synthTemplate(envType);
      expect(template.toJSON().Description).toBe(
        'TAK Team Manager Application Layer - Team, User and Channel Management'
      );
    }
  );
});

describe('feature-flag-gated wiring', () => {
  // Helper: read the APP container's ContainerDefinitions. There are now TWO
  // task definitions (the web app and the sync worker), so pick the app one by
  // its distinguishing trait — the container that publishes the app port 3000.
  // (The worker task def has no port mappings.)
  function appContainer(envType: 'dev-test' | 'prod', extraContext = {}) {
    const { template } = synthTemplate(envType, extraContext);
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    const defs = Object.values(taskDefs);
    // App + sync worker.
    expect(defs.length).toBe(2);
    const allContainers = defs.flatMap(
      (d) => (d as { Properties: { ContainerDefinitions: Array<Record<string, unknown>> } }).Properties.ContainerDefinitions
    );
    // The app container is the one listening on the app port.
    return allContainers.find((c) =>
      Array.isArray((c as { PortMappings?: Array<{ ContainerPort?: number }> }).PortMappings) &&
      (c as { PortMappings: Array<{ ContainerPort?: number }> }).PortMappings.some((p) => p.ContainerPort === 3000)
    ) as { EnvironmentFiles?: unknown[]; Image?: unknown };
  }

  it('attaches the S3 EnvironmentFile only when useS3TAKTeamManagerConfigFile is true', () => {
    const withFlag = appContainer('dev-test', { useS3TAKTeamManagerConfigFile: 'true' });
    expect(Array.isArray(withFlag.EnvironmentFiles)).toBe(true);
    expect((withFlag.EnvironmentFiles as unknown[]).length).toBeGreaterThan(0);

    const withoutFlag = appContainer('dev-test');
    // Off by default -> no EnvironmentFiles key (or an empty one).
    expect(withoutFlag.EnvironmentFiles === undefined || (withoutFlag.EnvironmentFiles as unknown[]).length === 0).toBe(true);
  });

  it('the strict boolean holds: "TRUE" does NOT arm the S3 EnvironmentFile', () => {
    const container = appContainer('dev-test', { useS3TAKTeamManagerConfigFile: 'TRUE' });
    expect(container.EnvironmentFiles === undefined || (container.EnvironmentFiles as unknown[]).length === 0).toBe(true);
  });
});

describe('stack outputs (cross-stack contract)', () => {
  it('exports the TAK-<Env>-TAKTeamManager-* names other stacks import by name', () => {
    const { template } = synthTemplate('prod');
    const outputs = template.findOutputs('*');
    const exportNames = Object.values(outputs)
      .map((o) => (o as { Export?: { Name?: string } }).Export?.Name)
      .filter(Boolean);

    for (const suffix of ['ServiceUrl', 'AlbDnsName', 'DatabaseEndpoint', 'OidcClientId', 'SyncWorkerServiceName']) {
      expect(exportNames).toContain(`TAK-Prod-TAKTeamManager-${suffix}`);
    }
  });
});

describe('sync worker service (separate ECS service, no ALB)', () => {
  // Find the sync-worker task def: the container whose command runs the worker.
  function workerContainer(envType: 'dev-test' | 'prod', extraContext = {}) {
    const { template } = synthTemplate(envType, extraContext);
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    const withContainers = Object.values(taskDefs).map(
      (d) => (d as { Properties: { Cpu?: string; Memory?: string; ContainerDefinitions: Array<Record<string, unknown>> } }).Properties
    );
    const workerDef = withContainers.find((p) =>
      p.ContainerDefinitions.some((c) => {
        const cmd = (c as { Command?: string[] }).Command;
        return Array.isArray(cmd) && cmd.join(' ').includes('server/workers/syncWorker.js');
      })
    );
    return workerDef;
  }

  it('runs node server/workers/syncWorker.js as its command', () => {
    const def = workerContainer('dev-test');
    expect(def).toBeDefined();
    const container = def!.ContainerDefinitions.find((c) =>
      Array.isArray((c as { Command?: string[] }).Command)
    ) as { Command: string[] };
    expect(container.Command).toEqual(['node', 'server/workers/syncWorker.js']);
  });

  it('carries the full OIDC env the shared startup validator requires (regression: AUTHENTIK_CLIENT_ID)', () => {
    // The worker runs the same configValidator REQUIRED_VARS as the app; a
    // trimmed env that omitted AUTHENTIK_CLIENT_ID made the worker crash at
    // startup ("AUTHENTIK_CLIENT_ID is missing or empty") and the service
    // rollout fail. Assert the worker container declares the OIDC vars.
    const def = workerContainer('dev-test');
    const container = def!.ContainerDefinitions.find((c) =>
      Array.isArray((c as { Command?: string[] }).Command)
    ) as { Environment?: Array<{ Name: string }> };
    const envNames = (container.Environment || []).map((e) => e.Name);
    for (const required of ['AUTHENTIK_URL', 'AUTHENTIK_CLIENT_ID', 'APP_URL', 'FRONTEND_URL', 'DB_HOST']) {
      expect(envNames).toContain(required);
    }
  });

  it('is sized at HALF the app task cpu/memory (dev-test 512/1024 -> 256/512)', () => {
    const def = workerContainer('dev-test');
    // Fargate task-level Cpu/Memory are strings in the template.
    expect(def!.Cpu).toBe('256');
    expect(def!.Memory).toBe('512');
  });

  it('is sized at HALF the app task cpu/memory (prod 1024/2048 -> 512/1024)', () => {
    const def = workerContainer('prod');
    expect(def!.Cpu).toBe('512');
    expect(def!.Memory).toBe('1024');
  });

  it('has NO port mappings and a health check on the worker health port (not the ALB)', () => {
    const def = workerContainer('dev-test');
    const container = def!.ContainerDefinitions.find((c) =>
      Array.isArray((c as { Command?: string[] }).Command)
    ) as { PortMappings?: unknown[]; HealthCheck?: { Command?: string[] } };
    // No published ports — the worker serves no ALB/task traffic.
    expect(container.PortMappings === undefined || container.PortMappings.length === 0).toBe(true);
    // Container health check probes the worker's own heartbeat health server.
    expect(container.HealthCheck).toBeDefined();
    expect(container.HealthCheck!.Command!.join(' ')).toContain('localhost:3001');
  });

  it('the worker service is NOT attached to any target group (only the app service is)', () => {
    const { template } = synthTemplate('dev-test');
    const services = template.findResources('AWS::ECS::Service');
    const withTargetGroup = Object.values(services).filter(
      (s) => Array.isArray((s as { Properties: { LoadBalancers?: unknown[] } }).Properties.LoadBalancers) &&
        (s as { Properties: { LoadBalancers: unknown[] } }).Properties.LoadBalancers.length > 0
    );
    // Exactly one service (the app) attaches to a target group; the worker does not.
    expect(withTargetGroup.length).toBe(1);
  });

  it('worker desiredCount mirrors the app: 1 in dev-test, 2 in prod', () => {
    const devServices = Object.values(synthTemplate('dev-test').template.findResources('AWS::ECS::Service'))
      .map((s) => (s as { Properties: { DesiredCount?: number } }).Properties.DesiredCount);
    // Both services at 1 in dev-test.
    expect(devServices.every((c) => c === 1)).toBe(true);

    const prodServices = Object.values(synthTemplate('prod').template.findResources('AWS::ECS::Service'))
      .map((s) => (s as { Properties: { DesiredCount?: number } }).Properties.DesiredCount);
    // Both services at 2 in prod.
    expect(prodServices.every((c) => c === 2)).toBe(true);
  });
});

describe('TAK Server TLS identity wiring (device management)', () => {
  // Returns [{ Name, Value }] Environment for every container across both task
  // defs (app + worker), so a single assertion can cover both services.
  function allContainerEnvs(extraContext: Record<string, unknown>) {
    const { template } = synthTemplate('dev-test', extraContext);
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    const containers = Object.values(taskDefs).flatMap(
      (d) => (d as { Properties: { ContainerDefinitions: Array<Record<string, unknown>> } }).Properties.ContainerDefinitions
    );
    return containers.map(
      (c) => ((c as { Environment?: Array<{ Name: string; Value: string }> }).Environment || [])
    );
  }

  it('wires TAK_SERVER_TLS_SERVERNAME=takserver on BOTH app and worker when device management is on', () => {
    // TAK Server presents CN=takserver / DNS:takserver only, never the dialed
    // host; without pinning the servername every Marti call fails identity
    // verification (ERR_TLS_CERT_ALTNAME_INVALID). Both the app and the worker
    // dial Marti, so both must carry it.
    const envs = allContainerEnvs({ deviceManagementEnabled: 'true' });

    // Anti-vacuity: at least the two service containers with a TAK_SERVER_URL.
    const takContainers = envs.filter((env) => env.some((e) => e.Name === 'TAK_SERVER_URL'));
    expect(takContainers.length).toBe(2);

    for (const env of takContainers) {
      const servername = env.find((e) => e.Name === 'TAK_SERVER_TLS_SERVERNAME');
      expect(servername).toBeDefined();
      expect(servername!.Value).toBe('takserver');
    }
  });

  it('does NOT wire TAK_SERVER_TLS_SERVERNAME when device management is off', () => {
    const envs = allContainerEnvs({ deviceManagementEnabled: 'false' });
    for (const env of envs) {
      expect(env.some((e) => e.Name === 'TAK_SERVER_TLS_SERVERNAME')).toBe(false);
      expect(env.some((e) => e.Name === 'TAK_SERVER_URL')).toBe(false);
    }
  });

  // The passphrase of the admin P12 is the per-stack TAK Server keystore passphrase, an ECS secret, never a literal
  function takContainers(extraContext: Record<string, unknown>) {
    const { template } = synthTemplate('dev-test', extraContext);
    const taskDefs = template.findResources('AWS::ECS::TaskDefinition');
    return {
      json: JSON.stringify(template.toJSON()),
      containers: Object.values(taskDefs)
        .flatMap((d) => (d as { Properties: { ContainerDefinitions: Array<Record<string, any>> } }).Properties.ContainerDefinitions)
        .filter((c) => (c.Environment || []).some((e: { Name: string }) => e.Name === 'TAK_SERVER_URL'))
    };
  }

  // Only the Sync_Worker talks to the TAK Server admin API, and only the web task mints enrollment tokens, so each
  // task carries exactly the standing credential it uses. The worker is the container with the admin cert source.
  function splitTasks(extraContext: Record<string, unknown>) {
    const { containers, json } = takContainers(extraContext);
    const names = (c: Record<string, any>) => ({
      env: (c.Environment || []).map((e: { Name: string }) => e.Name) as string[],
      secrets: (c.Secrets || []).map((x: { Name: string }) => x.Name) as string[]
    });
    const worker = containers.filter((c) => names(c).env.includes('TAK_ADMIN_CERT_SOURCE'));
    const web = containers.filter((c) => !names(c).env.includes('TAK_ADMIN_CERT_SOURCE'));
    return { worker, web, json, names };
  }

  it('injects TAK_ADMIN_CERT_PASSPHRASE as an ECS secret from the TakInfra export on the worker only', () => {
    const { worker, web, json, names } = splitTasks({ deviceManagementEnabled: 'true' });
    // Anti-vacuity: one container of each kind, both dial TAK Server's URL.
    expect(worker.length).toBe(1);
    expect(web.length).toBe(1);
    const secret = (worker[0].Secrets || []).find((x: { Name: string }) => x.Name === 'TAK_ADMIN_CERT_PASSPHRASE');
    expect(secret).toBeDefined();
    expect(JSON.stringify(secret.ValueFrom)).toContain('-TakInfra-TakKeystorePassSecretArn');
    expect(names(worker[0]).env).not.toContain('TAK_ADMIN_CERT_PASSPHRASE');
    expect(names(web[0]).secrets).not.toContain('TAK_ADMIN_CERT_PASSPHRASE');
    expect(names(web[0]).env).not.toContain('TAK_ADMIN_CERT_PASSPHRASE');
    expect(json).not.toContain('atakatak');
  });

  it('keeps the default passphrase on the worker only, and only with the temporary takLegacyKeystorePass switch', () => {
    const { worker, web, json, names } = splitTasks({ deviceManagementEnabled: 'true', takLegacyKeystorePass: 'true' });
    expect(worker.length).toBe(1);
    expect(web.length).toBe(1);
    const env = (worker[0].Environment || []).find((e: { Name: string }) => e.Name === 'TAK_ADMIN_CERT_PASSPHRASE');
    expect(env.Value).toBe('atakatak');
    expect(names(worker[0]).secrets).not.toContain('TAK_ADMIN_CERT_PASSPHRASE');
    expect(names(web[0]).env).not.toContain('TAK_ADMIN_CERT_PASSPHRASE');
    expect(json).not.toContain('TakKeystorePassSecretArn');
  });

  it('gives the web task no TAK admin certificate and keeps its TAK Server URL', () => {
    const { web, names } = splitTasks({ deviceManagementEnabled: 'true' });
    expect(web.length).toBe(1);
    for (const name of ['TAK_ADMIN_CERT_SOURCE', 'TAK_ADMIN_CERT_SECRET_ARN', 'TAK_ADMIN_CERT_PASSPHRASE']) {
      expect(names(web[0]).env).not.toContain(name);
      expect(names(web[0]).secrets).not.toContain(name);
    }
    expect(names(web[0]).env).toContain('TAK_SERVER_URL');
  });

  it('gives the Authentik admin token (AUTHENTIK_ENROLLMENT_ADMIN_TOKEN) to the web task only', () => {
    const { worker, web, names } = splitTasks({ deviceManagementEnabled: 'true' });
    expect(worker.length).toBe(1);
    expect(web.length).toBe(1);
    expect(names(web[0]).secrets).toContain('AUTHENTIK_ENROLLMENT_ADMIN_TOKEN');
    expect(names(worker[0]).secrets).not.toContain('AUTHENTIK_ENROLLMENT_ADMIN_TOKEN');
    expect(names(worker[0]).env).not.toContain('AUTHENTIK_ENROLLMENT_ADMIN_TOKEN');
  });

  it('lets only the worker task and execution roles read the TAK admin certificate, and only the web execution role read the Authentik admin token', () => {
    const { template } = synthTemplate('dev-test', { deviceManagementEnabled: 'true' });
    const policies = template.findResources('AWS::IAM::Policy');
    const readers = (needle: string) =>
      Object.values(policies)
        .filter((p: any) => JSON.stringify(p.Properties.PolicyDocument).includes(needle))
        .map((p: any) => JSON.stringify(p.Properties.Roles));
    const admin = readers('TakAdminCertSecretArn');
    const authentik = readers('AuthentikAdminTokenArn');
    // Anti-vacuity: both secrets are read by something.
    expect(admin.length).toBeGreaterThan(0);
    expect(authentik.length).toBeGreaterThan(0);
    for (const roles of admin) expect(roles).toMatch(/SyncWorker/);
    for (const roles of authentik) expect(roles).not.toMatch(/SyncWorker/);
  });
});
