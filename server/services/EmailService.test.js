/**
 * Unit tests for EmailService (Requirement 6.5: generic SMTP configuration
 * via nodemailer, not tied to any single provider).
 *
 * Covers:
 *  - the constructor builds a nodemailer transport from the generic
 *    EMAIL_* environment variables (host/port/auth/TLS/timeout), not
 *    AWS-specific credentials.
 *  - `sendEmail` looks up the template, substitutes variables, and
 *    dispatches via `transporter.sendMail`.
 *  - `sendVerificationEmail`, `sendApprovalEmail`, `sendDenialEmail` still
 *    delegate to `sendEmail` with the expected template key/variables.
 *  - `replaceVariables` substitutes template placeholders.
 *  - `getConfigValue` falls back to the default on a DB error.
 *
 * `nodemailer.createTransport` is mocked so no real SMTP connection is
 * ever made.
 */

jest.mock('../config/database', () => ({
  query: jest.fn()
}));

// The audit-write helper is mocked so the tests assert WHAT EmailService
// records (action / actor / target / details) without coupling to the raw
// audit_logs INSERT SQL. writeAuditLog's own best-effort-vs-transaction
// behaviour is the helper's concern, tested elsewhere.
jest.mock('../utils/auditLog', () => ({
  writeAuditLog: jest.fn().mockResolvedValue(undefined)
}));

const { writeAuditLog } = require('../utils/auditLog');

const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn().mockImplementation(() => ({
  sendMail: mockSendMail
}));
jest.mock('nodemailer', () => ({
  createTransport: mockCreateTransport
}));

const pool = require('../config/database');
const EmailService = require('./EmailService');

const ORIGINAL_ENV = { ...process.env };

describe('EmailService', () => {
  let service;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...ORIGINAL_ENV };
    process.env.EMAIL_HOST = 'smtp.example.com';
    process.env.EMAIL_PORT = '587';
    process.env.EMAIL_USERNAME = 'smtp-user';
    process.env.EMAIL_PASSWORD = 'smtp-pass';
    process.env.EMAIL_USE_TLS = 'true';
    process.env.EMAIL_USE_SSL = 'false';
    process.env.EMAIL_TIMEOUT = '10';
    process.env.EMAIL_FROM = 'noreply@example.com';
    mockSendMail.mockResolvedValue({ messageId: 'msg-123' });
    service = new EmailService();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  describe('constructor', () => {
    it('builds a nodemailer transport from the generic EMAIL_* variables', () => {
      expect(mockCreateTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'smtp.example.com',
          port: 587,
          secure: false,
          requireTLS: true,
          auth: {
            user: 'smtp-user',
            pass: 'smtp-pass'
          },
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 10000
        })
      );
    });

    it('uses implicit TLS (secure: true) and does not set requireTLS/ignoreTLS when EMAIL_USE_SSL=true', () => {
      process.env.EMAIL_USE_SSL = 'true';
      process.env.EMAIL_PORT = '465';
      mockCreateTransport.mockClear();

      new EmailService();

      const options = mockCreateTransport.mock.calls[0][0];
      expect(options.secure).toBe(true);
      expect(options.port).toBe(465);
      expect(options).not.toHaveProperty('requireTLS');
      expect(options).not.toHaveProperty('ignoreTLS');
    });

    it('sets ignoreTLS when EMAIL_USE_TLS=false and EMAIL_USE_SSL is not true', () => {
      process.env.EMAIL_USE_TLS = 'false';
      process.env.EMAIL_USE_SSL = 'false';
      mockCreateTransport.mockClear();

      new EmailService();

      const options = mockCreateTransport.mock.calls[0][0];
      expect(options.secure).toBe(false);
      expect(options.ignoreTLS).toBe(true);
      expect(options).not.toHaveProperty('requireTLS');
    });

    it('defaults port to 587 and timeout to 10s when EMAIL_PORT/EMAIL_TIMEOUT are unset', () => {
      delete process.env.EMAIL_PORT;
      delete process.env.EMAIL_TIMEOUT;
      mockCreateTransport.mockClear();

      new EmailService();

      const options = mockCreateTransport.mock.calls[0][0];
      expect(options.port).toBe(587);
      expect(options.connectionTimeout).toBe(10000);
    });

    // Regression: an ECS EnvironmentFile does not strip surrounding quotes, so
    // EMAIL_FROM="Name <addr>" arrived with literal quotes and nodemailer
    // mangled the From header into `<"Name addr"@host>`. The constructor now
    // strips one matched surrounding quote pair.
    it('strips a matched pair of surrounding quotes from EMAIL_FROM', () => {
      process.env.EMAIL_FROM = '"TAK.NZ Account <account@tak.nz>"';

      const svc = new EmailService();

      expect(svc.fromAddress).toBe('TAK.NZ Account <account@tak.nz>');
    });

    it('leaves an already-unquoted EMAIL_FROM untouched', () => {
      process.env.EMAIL_FROM = 'TAK.NZ Account <account@tak.nz>';

      const svc = new EmailService();

      expect(svc.fromAddress).toBe('TAK.NZ Account <account@tak.nz>');
    });

    it('uses the de-quoted EMAIL_FROM as the sent message From header', async () => {
      process.env.EMAIL_FROM = '"TAK.NZ Account <account@tak.nz>"';
      const svc = new EmailService();
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Subj', body_template: 'Body' }]
      });

      await svc.sendEmail('user@example.com', 'any_template', {});

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'TAK.NZ Account <account@tak.nz>' })
      );
    });
  });

  describe('sendEmail', () => {
    it('sends via transporter.sendMail with the expected shape', async () => {
      pool.query.mockResolvedValue({
        rows: [
          {
            subject_template: 'Hello {{name}}',
            body_template: 'Welcome, {{name}}!'
          }
        ]
      });

      const result = await service.sendEmail('user@example.com', 'some_template', {
        name: 'Alice'
      });

      expect(mockSendMail).toHaveBeenCalledTimes(1);
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: 'noreply@example.com',
          to: 'user@example.com',
          subject: 'Hello Alice',
          text: 'Welcome, Alice!',
          html: expect.stringContaining('Welcome, Alice!')
        })
      );
      expect(result).toEqual({ messageId: 'msg-123' });
    });

    it('throws when the template is not found and does not call sendMail', async () => {
      pool.query.mockResolvedValue({ rows: [] });

      await expect(
        service.sendEmail('user@example.com', 'missing_template')
      ).rejects.toThrow('Email template not found: missing_template');

      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it('propagates an error thrown by the SMTP transport', async () => {
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Subj', body_template: 'Body' }]
      });
      mockSendMail.mockRejectedValue(new Error('SMTP server unreachable'));

      await expect(
        service.sendEmail('user@example.com', 'some_template')
      ).rejects.toThrow('SMTP server unreachable');
    });
  })

  // Every outbound email is audited from this single choke point, so a new
  // send site is covered automatically and the trail records both what went
  // out and what failed to.
  describe('audit logging', () => {
    it('writes an email.sent audit row after a successful send, with recipient/templateKey/messageId in details', async () => {
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Subj', body_template: 'Body' }]
      });
      mockSendMail.mockResolvedValue({ messageId: 'msg-999' });

      await service.sendEmail('user@example.com', 'some_template', {})

      expect(writeAuditLog).toHaveBeenCalledTimes(1);
      expect(writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'email.sent',
          resourceType: 'email',
          userId: null,       // no context supplied -> background/no-actor
          resourceId: null,   // no target user supplied
          details: expect.objectContaining({
            recipient: 'user@example.com',
            templateKey: 'some_template',
            messageId: 'msg-999'
          })
        })
      );
    });

    it('threads the caller context (actorUserId -> userId, targetUserId -> resourceId) onto the audit row', async () => {
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Subj', body_template: 'Body' }]
      });

      await service.sendEmail('user@example.com', 'some_template', {}, { actorUserId: 7, targetUserId: 42 })

      expect(writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'email.sent',
          resourceType: 'email',
          userId: 7,
          resourceId: 42
        })
      );
    });

    it('writes an email.send_failed audit row (with the error) when the transport throws, before re-throwing', async () => {
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Subj', body_template: 'Body' }]
      });
      mockSendMail.mockRejectedValue(new Error('SMTP server unreachable'));

      await expect(
        service.sendEmail('user@example.com', 'some_template', {}, { actorUserId: 7, targetUserId: 42 })
      ).rejects.toThrow('SMTP server unreachable');

      expect(writeAuditLog).toHaveBeenCalledTimes(1);
      expect(writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'email.send_failed',
          resourceType: 'email',
          userId: 7,
          resourceId: 42,
          details: expect.objectContaining({
            recipient: 'user@example.com',
            templateKey: 'some_template',
            error: 'SMTP server unreachable'
          })
        })
      );
    });

    it('does NOT write an audit row when the template is missing (nothing was sent)', async () => {
      pool.query.mockResolvedValue({ rows: [] });

      await expect(
        service.sendEmail('user@example.com', 'missing_template')
      ).rejects.toThrow('Email template not found: missing_template');

      // A missing template throws BEFORE the transport is touched -- there is
      // no send attempt to record, sent or failed.
      expect(writeAuditLog).not.toHaveBeenCalled();
    });

    it('still returns the send result when the audit write itself rejects (audit is best-effort, never load-bearing)', async () => {
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Subj', body_template: 'Body' }]
      });
      mockSendMail.mockResolvedValue({ messageId: 'msg-abc' });
      // A rejecting audit write must NOT turn a delivered email into a thrown
      // error -- the send already happened. (The real writeAuditLog swallows
      // its own failure; auditEmail catches too, so this holds regardless.)
      writeAuditLog.mockRejectedValueOnce(new Error('audit down'));

      const result = await service.sendEmail('user@example.com', 'some_template');

      expect(result).toEqual({ messageId: 'msg-abc' });
    });
  });

  describe('replaceVariables', () => {
    it('substitutes all occurrences of each placeholder', () => {
      const result = service.replaceVariables('{{a}} and {{a}} and {{b}}', {
        a: 'X',
        b: 'Y'
      });
      expect(result).toBe('X and X and Y');
    });

    it('replaces a null/undefined variable value with an empty string', () => {
      const result = service.replaceVariables('Hello {{name}}', { name: undefined });
      expect(result).toBe('Hello ');
    });

    it('leaves a placeholder untouched when no matching key is supplied at all', () => {
      const result = service.replaceVariables('Hello {{name}}', {});
      expect(result).toBe('Hello {{name}}');
    });
  });

  describe('sendVerificationEmail', () => {
    it('sends the access_request_verification template with a verification link', async () => {
      pool.query
        .mockResolvedValueOnce({ rows: [{ config_value: '48' }] }) // getConfigValue
        .mockResolvedValueOnce({
          rows: [{ subject_template: 'Verify', body_template: '{{verification_link}} in {{expiry_hours}}h' }]
        });
      process.env.FRONTEND_URL = 'https://app.example.com';

      await service.sendVerificationEmail('user@example.com', 'tok-123');

      const sentArgs = mockSendMail.mock.calls[0][0];
      expect(sentArgs.text).toBe('https://app.example.com/request-access?token=tok-123 in 48h');
    });
  });

  describe('sendApprovalEmail', () => {
    it('sends the access_request_approved template with the supplied details', async () => {
      process.env.PASSWORD_RESET_URL = 'https://reset.example.com';
      process.env.ACCOUNT_LOGIN_URL = 'https://login.example.com';

      pool.query.mockResolvedValue({
        rows: [
          {
            subject_template: 'Approved',
            body_template: 'Team: {{team_path}} User: {{username}} Callsign: {{callsign}} Reset: {{password_reset_url}} Login: {{login_url}}'
          }
        ]
      });

      await service.sendApprovalEmail('user@example.com', {
        teamPath: 'FENZ - Southland',
        username: 'user@example.com',
        callsign: 'FENZ-STL-User'
      });

      const sentArgs = mockSendMail.mock.calls[0][0];
      expect(sentArgs.text).toBe('Team: FENZ - Southland User: user@example.com Callsign: FENZ-STL-User Reset: https://reset.example.com Login: https://login.example.com');

      delete process.env.PASSWORD_RESET_URL;
      delete process.env.ACCOUNT_LOGIN_URL;
    });

    it('uses a one-time activation link made for the user when activationUserId is given, not the generic page', async () => {
      process.env.PASSWORD_RESET_URL = 'https://reset.example.com';
      const authentikService = require('./authentik');
      const spy = jest.spyOn(authentikService, 'createActivationLink').mockResolvedValue({ link: 'https://account.example.test/flow?flow_token=t1', windowExpiresAt: new Date('2030-01-08T00:00:00Z') });
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Approved', body_template: 'Reset: {{password_reset_url}}' }]
      });
      await service.sendApprovalEmail('user@example.com', { teamPath: 'FENZ - Southland', activationUserId: 'pk-42' });
      expect(spy).toHaveBeenCalledWith('pk-42');
      expect(mockSendMail.mock.calls[0][0].text).toBe('Reset: https://account.example.test/flow?flow_token=t1');
      // the end of the window is mirrored into users.activation_expires_at
      const windowWrite = pool.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE users SET activation_expires_at'));
      expect(windowWrite[1]).toEqual([new Date('2030-01-08T00:00:00Z'), 'pk-42']);
      spy.mockRestore();
      delete process.env.PASSWORD_RESET_URL;
    });
    it('still sends the email when the activation window cannot be recorded', async () => {
      const authentikService = require('./authentik');
      const spy = jest.spyOn(authentikService, 'createActivationLink').mockResolvedValue({ link: 'https://account.example.test/flow?flow_token=t2', windowExpiresAt: new Date('2030-01-08T00:00:00Z') });
      pool.query.mockImplementation((sql) => {
        if (String(sql).includes('UPDATE users SET activation_expires_at')) {
          return Promise.reject(new Error('column missing'));
        }
        return Promise.resolve({ rows: [{ subject_template: 'Approved', body_template: 'Reset: {{password_reset_url}}' }] });
      });
      await service.sendApprovalEmail('user@example.com', { activationUserId: 'pk-42' });
      expect(mockSendMail.mock.calls[0][0].text).toBe('Reset: https://account.example.test/flow?flow_token=t2');
      spy.mockRestore();
    });
    it('sendMfaResetEmail makes a new activation link, records the window, and sends the mfa_reset template', async () => {
      const authentikService = require('./authentik');
      const spy = jest.spyOn(authentikService, 'createActivationLink').mockResolvedValue({ link: 'https://account.example.test/flow?flow_token=t9', windowExpiresAt: new Date('2030-01-08T00:00:00Z') });
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Again', body_template: 'Hi {{first_name}} {{password_reset_url}}' }]
      });
      await service.sendMfaResetEmail('user@example.com', { firstName: 'Pat', activationUserId: 'pk-42' }, { actorUserId: 1, targetUserId: 2 });
      expect(spy).toHaveBeenCalledWith('pk-42');
      expect(pool.query.mock.calls.some(([sql, params]) => String(sql).includes('FROM email_templates') && params[0] === 'mfa_reset')).toBe(true);
      expect(mockSendMail.mock.calls[0][0].text).toBe('Hi Pat https://account.example.test/flow?flow_token=t9');
      spy.mockRestore();
    });
    it('sendMfaResetEmail sends nothing when the link cannot be made', async () => {
      const authentikService = require('./authentik');
      const spy = jest.spyOn(authentikService, 'createActivationLink').mockRejectedValue(new Error('Authentik is down'));
      await expect(service.sendMfaResetEmail('user@example.com', { activationUserId: 'pk-42' })).rejects.toThrow('Authentik is down');
      expect(mockSendMail).not.toHaveBeenCalled();
      spy.mockRestore();
    });
    it('keeps the generic page for an existing user (no activationUserId) and makes no link', async () => {
      process.env.PASSWORD_RESET_URL = 'https://reset.example.com';
      const authentikService = require('./authentik');
      const spy = jest.spyOn(authentikService, 'createActivationLink');
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Approved', body_template: 'Reset: {{password_reset_url}}' }]
      });
      await service.sendApprovalEmail('user@example.com', { teamPath: 'FENZ - Southland' });
      expect(spy).not.toHaveBeenCalled();
      expect(mockSendMail.mock.calls[0][0].text).toBe('Reset: https://reset.example.com');
      spy.mockRestore();
      delete process.env.PASSWORD_RESET_URL;
    });
    it('sends nothing when the activation link cannot be made', async () => {
      const authentikService = require('./authentik');
      const spy = jest.spyOn(authentikService, 'createActivationLink').mockRejectedValue(new Error('Authentik is down'));
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Approved', body_template: 'Reset: {{password_reset_url}}' }]
      });
      await expect(service.sendApprovalEmail('user@example.com', { activationUserId: 'pk-42' })).rejects.toThrow('Authentik is down');
      expect(mockSendMail).not.toHaveBeenCalled();
      spy.mockRestore();
    });
    it('threads the audit context through to the email.sent row', async () => {
      pool.query.mockResolvedValue({
        rows: [{ subject_template: 'Approved', body_template: 'Body' }]
      });

      await service.sendApprovalEmail(
        'user@example.com',
        { teamPath: 'FENZ', username: 'user@example.com' },
        { actorUserId: 11, targetUserId: 22 }
      );

      expect(writeAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'email.sent',
          resourceType: 'email',
          userId: 11,
          resourceId: 22,
          // no activation link was made, so this is the existing-account email
          details: expect.objectContaining({ templateKey: 'access_request_approved_existing_account' })
        })
      );
    });

    describe('which approval email a person gets', () => {
      const templateKeyRead = () => {
        const call = pool.query.mock.calls.find(([sql]) => String(sql).includes('FROM email_templates'));
        return call ? call[1][0] : undefined;
      };
      const stubActivationLink = () => {
        const authentikService = require('./authentik');
        return jest.spyOn(authentikService, 'createActivationLink').mockResolvedValue({
          link: 'https://account.example.test/flow?flow_token=t5',
          windowExpiresAt: new Date('2030-01-08T00:00:00Z')
        });
      };

      beforeEach(() => {
        pool.query.mockResolvedValue({ rows: [{ subject_template: 'Approved', body_template: 'Body' }] });
      });

      it('a person with an activation link gets access_request_approved, which explains the steps', async () => {
        const spy = stubActivationLink();
        await service.sendApprovalEmail('user@example.com', { activationUserId: 'pk-42' });
        expect(templateKeyRead()).toBe('access_request_approved');
        spy.mockRestore();
      });

      it('a person who already has an account (no activation link) gets access_request_approved_existing_account', async () => {
        const authentikService = require('./authentik');
        const spy = jest.spyOn(authentikService, 'createActivationLink');
        await service.sendApprovalEmail('user@example.com', { teamPath: 'FENZ' });
        expect(templateKeyRead()).toBe('access_request_approved_existing_account');
        // no link is made and no activation window is recorded for them
        expect(spy).not.toHaveBeenCalled();
        expect(pool.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE users SET activation_expires_at'))).toBe(false);
        spy.mockRestore();
      });

      it.each([undefined, null, '', 0])('chooses by whether a link was asked for: activationUserId %p is the existing-account email', async (activationUserId) => {
        await service.sendApprovalEmail('user@example.com', { activationUserId });
        expect(templateKeyRead()).toBe('access_request_approved_existing_account');
      });

      it('gives both emails the sign-in page as {{login_url}}, and the existing-account one a body with no activation link', async () => {
        process.env.ACCOUNT_LOGIN_URL = 'https://login.example.test';
        pool.query.mockResolvedValue({
          rows: [{ subject_template: 'Approved', body_template: 'Sign in at {{login_url}} | link={{password_reset_url}}' }]
        });
        await service.sendApprovalEmail('user@example.com', {});
        expect(mockSendMail.mock.calls[0][0].text).toMatch(/^Sign in at https:\/\/login\.example\.test \| link=/);
        delete process.env.ACCOUNT_LOGIN_URL;
      });
    });
  });

  describe('sendDenialEmail', () => {
    it('never sends a denial reason, even from a template that still asks for it', async () => {
      pool.query.mockResolvedValue({
        rows: [
          {
            subject_template: 'Denied',
            body_template: 'Hi {{first_name}}, denied for {{team_path}}.\n\nReason: {{denial_reason}}'
          }
        ]
      });

      await service.sendDenialEmail('user@example.com', { teamPath: 'FENZ', firstName: 'Alice', denialReason: 'not eligible' });

      const sentArgs = mockSendMail.mock.calls[0][0];
      expect(sentArgs.text).toBe('Hi Alice, denied for FENZ.');
      expect(sentArgs.html).not.toContain('not eligible');
      expect(sentArgs.html).not.toContain('denial_reason');
    });
  });

  describe('getConfigValue', () => {
    it('returns the DB value when present', async () => {
      pool.query.mockResolvedValue({ rows: [{ config_value: '72' }] });
      const value = await service.getConfigValue('email_verification_hours', '24');
      expect(value).toBe('72');
    });

    it('returns the default value when no row is found', async () => {
      pool.query.mockResolvedValue({ rows: [] });
      const value = await service.getConfigValue('missing_key', '24');
      expect(value).toBe('24');
    });

    it('returns the default value when the query throws', async () => {
      pool.query.mockRejectedValue(new Error('DB unreachable'));
      const value = await service.getConfigValue('email_verification_hours', '24');
      expect(value).toBe('24');
    });
  });
});
