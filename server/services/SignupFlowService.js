const crypto = require('crypto');
const pool = require('../config/database');
const EmailService = require('./EmailService');
const SignupCodeService = require('./SignupCodeService');
const { ORGANISATION_JOIN, buildEligibilityConditions } = require('./signupEligibility');
const UserProvisioningService = require('./UserProvisioningService');
const logger = require('../config/logger').createLogger('SignupFlowService');

const emailService = new EmailService();

class SignupFlowService {
  /**
   * Determine the current state of an email in the system.
   * Priority chain (first match wins):
   * 1. Active account → 'active'
   * 2. Pending approval → 'pending_approval'
   * 3. Pending verification (valid token) → 'pending_verification_valid'
   * 4. Pending verification (expired token) → 'pending_verification_expired'
   * 5. None → 'new'
   */
  async determineEmailState(email) {
    // Check for active account (must have a direct team membership to be considered active)
    //
    // account-lifecycle-management Requirement 5.1 (task 10.1): also reads
    // `account_status`, and only classifies 'active' when it equals
    // 'active'. A match whose `account_status = 'orphaned'` falls through
    // to the existing access_requests-based checks below and, finding
    // none (an orphaned account by definition predates this NEW sign-up
    // attempt), returns 'new' -- the SAME code path an entirely-unseen
    // email already takes. This keeps this method's own contract simple:
    // it answers "should I treat this email as new," not "does this
    // email have history" -- Account_Reclaim itself is detected later, at
    // approval time (RequestApprovalService), not here.
    const userResult = await pool.query(
      `SELECT u.id, u.account_status FROM users u
       JOIN team_memberships tm ON u.id = tm.user_id AND tm.inherited_from_team_id IS NULL
       WHERE u.email = $1 LIMIT 1`,
      [email]
    );
    if (userResult.rows.length > 0 && userResult.rows[0].account_status === 'active') {
      return 'active';
    }

    // Check access_requests for this email — most recent first
    const requestResult = await pool.query(
      `SELECT email_verified, email_verification_expires_at, status, target_team_id
       FROM access_requests
       WHERE requester_email = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [email]
    );

    if (requestResult.rows.length > 0) {
      const req = requestResult.rows[0];

      // Fully submitted (Step 2 done): email verified + team selected + pending admin
      if (req.email_verified && req.status === 'pending' && req.target_team_id) {
        return 'pending_approval';
      }

      // Step 1 done, Step 2 not done (token active, email NOT yet verified by token click)
      if (!req.email_verified) {
        const expiresAt = new Date(req.email_verification_expires_at);
        if (expiresAt > new Date()) return 'pending_verification_valid';
        return 'pending_verification_expired';
      }

      // Edge case: email_verified=true but no team (inconsistent state from old flow)
      // Treat as if no request exists — allow new flow to start fresh
      if (req.email_verified && !req.target_team_id) {
        return 'new';
      }
    }

    return 'new';
  }

  /**
   * Step 1: Process an email submission. Determines email state and sends
   * the appropriate email. Always returns the same response shape.
   * @param {string} email - normalized email
   * @param {string|null} code - optional sign-up code (raw, no dash)
   * @returns {Promise<{message: string}>}
   */
  async initiateSignup(email, code) {
    const state = await this.determineEmailState(email);

    switch (state) {
      case 'new': {
        // Clean up stale/inconsistent rows from previous attempts
        await pool.query(
          `DELETE FROM access_requests 
           WHERE requester_email = $1 
           AND (
             (email_verified = true AND target_team_id IS NULL)
             OR (email_verified = false AND email_verification_expires_at <= NOW())
             OR status IN ('expired', 'denied')
           )`,
          [email]
        );

        const token = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // NOW + 24h

        const insertValues = [
          email,
          token,
          expiresAt,
          false,
          'pending',
          'new_account'
        ];

        let query = `INSERT INTO access_requests
          (requester_email, email_verification_token, email_verification_expires_at, email_verified, status, request_type`;
        let valuePlaceholders = '$1, $2, $3, $4, $5, $6';

        // If code is provided and valid format, store it
        if (code && SignupCodeService.isValidCodeFormat(code)) {
          const normalized = code.replace(/-/g, '').toUpperCase();
          query += ', signup_code_used';
          valuePlaceholders += ', $7';
          insertValues.push(normalized);
        }

        query += `) VALUES (${valuePlaceholders})`;

        await pool.query(query, insertValues);
        await emailService.sendVerificationEmail(email, token, '');
        break;
      }

      case 'pending_verification_valid': {
        // Re-send the same token
        const result = await pool.query(
          `SELECT email_verification_token FROM access_requests
           WHERE requester_email = $1 AND email_verified = false
             AND email_verification_expires_at > NOW()
           ORDER BY created_at DESC LIMIT 1`,
          [email]
        );
        const existingToken = result.rows[0].email_verification_token;
        await emailService.sendVerificationEmail(email, existingToken, '');
        break;
      }

      case 'pending_verification_expired': {
        // Invalidate old token, generate new one
        const newToken = crypto.randomUUID();
        const newExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

        await pool.query(
          `UPDATE access_requests
           SET email_verification_token = $1, email_verification_expires_at = $2
           WHERE requester_email = $3 AND email_verified = false
             AND email_verification_expires_at <= NOW()`,
          [newToken, newExpiresAt, email]
        );
        await emailService.sendVerificationEmail(email, newToken, '');
        break;
      }

      case 'pending_approval': {
        // Send "still being reviewed" informational email
        try {
          await emailService.sendEmail(email, 'signup_pending_review', {});
        } catch (err) {
          // Template may not exist yet — log and continue gracefully
          logger.warn({ err }, 'Failed to send signup_pending_review email');
        }
        break;
      }

      case 'active': {
        // Send "you already have an account" email with password reset link
        try {
          await emailService.sendEmail(email, 'signup_already_active', {
            password_reset_url: process.env.PASSWORD_RESET_URL || ''
          });
        } catch (err) {
          // Template may not exist yet — log and continue gracefully
          logger.warn({ err }, 'Failed to send signup_already_active email');
        }
        break;
      }
    }

    return { message: 'Check your email to continue' };
  }

  /**
   * Get available teams for a verified email.
   * Applies: can_join + code visibility + org domain restrictions.
   * @param {string} token - verification token
   * @param {string|null} code - optional sign-up code from session
   * @returns {Promise<{teams: Array, email: string, codeTeamMessage?: string, codeTeamId?: number, codeScope?: 'team'|'organisation'}>}
   */
  async getAvailableTeams(token, code) {
    // 1. Validate the verification token
    const tokenResult = await pool.query(
      `SELECT id, requester_email, signup_code_used FROM access_requests
       WHERE email_verification_token = $1
         AND email_verification_expires_at > NOW()
         AND email_verified = false
       LIMIT 1`,
      [token]
    );

    if (tokenResult.rows.length === 0) {
      throw new Error('Invalid or expired verification link');
    }

    const row = tokenResult.rows[0];
    const email = row.requester_email;

    // 2. Extract the email domain
    const domain = email.split('@')[1];

    // 3. Determine the effective code to use
    // Use provided code, or fall back to stored code from initiation
    const effectiveCode = code
      ? code.replace(/-/g, '').toUpperCase()
      : (row.signup_code_used || '');

    // 4. Run the team filtering query. The eligibility rule (can_join, public,
    // private-ancestor cascade, sign-up code gate, Organisation domain
    // restriction) is defined once in ./signupEligibility.js and shared with
    // submitTeamAccess so the list and the submit-time re-check cannot drift.
    //
    // `path` is the chain of Sub_Team names between the Organisation and the
    // team (NULL for the Organisation itself), so a deeply nested team can be
    // shown in context. `org_id` is used below to scope the list to an
    // Organisation when its code was presented, and is not returned.
    const teamsResult = await pool.query(
      `SELECT t.id, t.name, t.description,
              CASE
                WHEN t.parent_team_id IS NOT NULL THEN
                  COALESCE(org.callsign_prefix, org.name, '') || ' - ' || t.name
                ELSE t.name
              END as display_name,
              org.id AS org_id,
              (
                WITH RECURSIVE chain AS (
                  SELECT id, name, parent_team_id, 0 AS depth FROM teams WHERE id = t.id
                  UNION ALL
                  SELECT p.id, p.name, p.parent_team_id, c.depth + 1
                  FROM teams p JOIN chain c ON p.id = c.parent_team_id
                )
                SELECT string_agg(name, ' > ' ORDER BY depth DESC) FROM chain WHERE parent_team_id IS NOT NULL
              ) AS path
       FROM teams t
       ${ORGANISATION_JOIN}
       WHERE ${buildEligibilityConditions({ codeParam: 1, domainParam: 2 })}
       ORDER BY display_name`,
      [effectiveCode, domain]
    );

    let teams = teamsResult.rows;

    // 5. If a code was presented, work out what it unlocks.
    //   - A Team code: the client locks the selection to that team
    //     (`codeTeamId`), exactly as before.
    //   - An Organisation code where the Organisation covers its Sub_Teams
    //     (`codeScope: 'organisation'`): the list is narrowed to that
    //     Organisation and its eligible Sub_Teams and the client shows a
    //     selector, preselected on the Organisation.
    // A code whose team is excluded (e.g. by the Organisation's domain
    // restriction) gets a message, and the list is left as it was.
    let codeTeamMessage;
    let codeTeamIdForClient;
    let codeScope;
    if (effectiveCode) {
      const codeTeamResult = await pool.query(
        `SELECT sc.team_id, t.parent_team_id, t.signup_code_covers_sub_teams
         FROM signup_codes sc JOIN teams t ON t.id = sc.team_id
         WHERE sc.code = $1`,
        [effectiveCode]
      );

      if (codeTeamResult.rows.length > 0) {
        const codeRow = codeTeamResult.rows[0];
        const codeTeamId = codeRow.team_id;
        const codeTeamInList = teams.some(t => t.id === codeTeamId);
        if (!codeTeamInList) {
          codeTeamMessage = 'The team associated with this code requires an email address from that organisation';
        } else {
          codeTeamIdForClient = codeTeamId;
          const isOrgCoveringSubTeams = codeRow.parent_team_id == null
            && codeRow.signup_code_covers_sub_teams === true;
          if (isOrgCoveringSubTeams) {
            codeScope = 'organisation';
            teams = teams.filter(t => t.org_id === codeTeamId);
          } else {
            codeScope = 'team';
          }
        }
      }
    }

    // `org_id` is an internal scoping column, not part of the response.
    teams = teams.map((team) => {
      const copy = { ...team };
      delete copy.org_id;
      return copy;
    });

    const result = { teams, email };
    if (codeTeamMessage) {
      result.codeTeamMessage = codeTeamMessage;
    }
    if (codeTeamIdForClient) {
      result.codeTeamId = codeTeamIdForClient;
    }
    if (codeScope) {
      result.codeScope = codeScope;
    }
    return result;
  }

  /**
   * Resolves the requester email address associated with a still-valid,
   * not-yet-consumed verification token, without consuming it or
   * otherwise mutating any row.
   *
   * Used by `emailKeyedRequestAccessLimiter`
   * (`server/middleware/rateLimiters.js`) so `POST /requests/team-access`
   * -- whose request body carries the verification token rather than the
   * email address directly -- can still be rate-limited per email
   * (Requirement 7.2), consistent with `POST /requests/initiate`'s
   * email-in-body case.
   *
   * Returns `null` (never throws) for an invalid/expired/already-consumed
   * token, so a rate-limiting middleware calling this can fail open on
   * "no email to key against" and let the route handler's own token
   * validation produce the actual error response.
   *
   * @param {string} token
   * @returns {Promise<string|null>}
   */
  async resolveEmailByToken(token) {
    if (typeof token !== 'string' || token.trim().length === 0) {
      return null;
    }

    const tokenResult = await pool.query(
      `SELECT requester_email FROM access_requests
       WHERE email_verification_token = $1
         AND email_verification_expires_at > NOW()
         AND email_verified = false
       LIMIT 1`,
      [token]
    );

    return tokenResult.rows[0]?.requester_email ?? null;
  }

  /**
   * Step 2: Create an access request for a verified user.
   * Consumes the verification token.
   * @param {Object} data - {token, firstName, lastName, teamId}
   * @returns {Promise<{requestId: number}>}
   */
  async submitTeamAccess({ token, firstName, lastName, teamId, reason }) {
    // 1. Validate the verification token
    const tokenResult = await pool.query(
      `SELECT id, requester_email, signup_code_used FROM access_requests
       WHERE email_verification_token = $1
         AND email_verification_expires_at > NOW()
         AND email_verified = false
       LIMIT 1`,
      [token]
    );

    if (tokenResult.rows.length === 0) {
      throw new Error('Invalid or expired verification link');
    }

    const row = tokenResult.rows[0];
    const email = row.requester_email;
    const accessRequestId = row.id;
    const storedCode = row.signup_code_used || '';

    // 2. Verify the team is eligible (can_join + code/domain checks)
    const domain = email.split('@')[1];
    const eligibilityResult = await pool.query(
      `SELECT t.id
       FROM teams t
       ${ORGANISATION_JOIN}
       WHERE t.id = $1
         AND ${buildEligibilityConditions({ codeParam: 2, domainParam: 3 })}`,
      [teamId, storedCode, domain]
    );

    if (eligibilityResult.rows.length === 0) {
      throw new Error('Selected team is not available');
    }

    // 2b. Refuse an address TAK Server cannot carry as a username (for example
    // one containing "+"), now that the team and so the Organisation are known.
    // The check looks only at the submitted address, so it reveals nothing
    // about whether an account exists. It throws before the token is consumed,
    // so the requester can start again with another address.
    await UserProvisioningService.assertEmailUsableAsUsername(teamId, email);

    // 3. Update the access_request row: set name, team, reason, mark email verified (consuming the token)
    await pool.query(
      `UPDATE access_requests
       SET requester_first_name = $1,
           requester_last_name = $2,
           target_team_id = $3,
           justification = $4,
           email_verified = true
       WHERE id = $5`,
      [firstName, lastName, teamId, reason, accessRequestId]
    );

    return { requestId: accessRequestId };
  }
}

module.exports = SignupFlowService;
