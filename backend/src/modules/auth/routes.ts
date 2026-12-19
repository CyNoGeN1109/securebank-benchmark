/**
 * HTTP routes of the auth module.
 *
 * `/api/auth/*` — public and semi-public authentication endpoints.
 * `/api/me/*`   — self-service endpoints; every route requires a fully authenticated session.
 *
 * Global middleware (app.ts / core) already provides: JSON body parsing with a size limit,
 * Origin checking for state-changing requests, session resolution and CSRF validation for any
 * request carrying a session. Handlers here add route guards, rate limits and strict schema
 * validation, then delegate to the services. Handlers contain no business logic.
 *
 * @module auth/routes
 */
import { Router, type Request, type Response } from 'express';
import { requireAuth, requireStepUp } from '../../core/auth.js';
import { clearSessionCookies, setSessionCookies } from '../../core/session.js';
import { body, params, queryParams } from '../../core/validate.js';
import * as account from './accountService.js';
import { RATE_LIMITS } from './config.js';
import { contextOf } from './context.js';
import { limitIp, limitSession, limitUser, requirePendingMfa } from './guards.js';
import * as mfa from './mfaService.js';
import {
  changePasswordBody,
  forgotPasswordBody,
  listQuery,
  loginBody,
  mfaDisableBody,
  mfaEnableBody,
  mfaVerifyBody,
  registerBody,
  resendVerificationBody,
  resetPasswordBody,
  sessionIdParams,
  stepUpBody,
  updateProfileBody,
  verifyEmailBody,
} from './schemas.js';
import * as auth from './service.js';

// =============================================================================================
// /api/auth
// =============================================================================================

/** Build the `/api/auth` router. */
export function buildAuthRouter(): Router {
  const r = Router();

  /**
   * GET /api/auth/session
   * Lightweight state probe for the SPA. Reveals only the caller's own session state.
   */
  r.get('/session', (req: Request, res: Response) => {
    const a = req.auth;
    res.json({
      authenticated: Boolean(a?.mfaVerified),
      mfaPending: Boolean(a && !a.mfaVerified),
      stepUpActive: Boolean(a?.mfaVerified && a.stepUpUntil && new Date(a.stepUpUntil).getTime() > Date.now()),
    });
  });

  /** POST /api/auth/register -> 202, uniform. */
  r.post('/register', limitIp('register', RATE_LIMITS.registerPerIp), async (req, res) => {
    const input = body(req, registerBody);
    const out = await auth.register(contextOf(req), input);
    res.status(202).json(out);
  });

  /** POST /api/auth/verify-email {token, password} */
  r.post('/verify-email', limitIp('verify-email', RATE_LIMITS.verifyEmailPerIp), async (req, res) => {
    const { token, password } = body(req, verifyEmailBody);
    res.json(await auth.verifyEmail(contextOf(req), token, password));
  });

  /** POST /api/auth/verify-email/resend {email} -> 202, uniform. */
  r.post('/verify-email/resend', limitIp('resend-verification', RATE_LIMITS.resendVerificationPerIp), async (req, res) => {
    const { email } = body(req, resendVerificationBody);
    res.status(202).json(await auth.resendVerification(contextOf(req), email));
  });

  /** POST /api/auth/login {email, password} -> {mfaRequired} + session cookies. */
  r.post('/login', limitIp('login', RATE_LIMITS.loginPerIp), async (req, res) => {
    const { email, password } = body(req, loginBody);
    const result = await auth.login(contextOf(req), email, password);
    setSessionCookies(res, result.session);
    res.json({ mfaRequired: result.mfaRequired });
  });

  /**
   * POST /api/auth/mfa/verify {code}
   * The only route reachable with a password-authenticated, not-yet-MFA-verified session.
   */
  r.post(
    '/mfa/verify',
    requirePendingMfa,
    limitSession('mfa-verify', RATE_LIMITS.mfaVerifyPerSession),
    limitUser('mfa-verify', RATE_LIMITS.mfaVerifyPerUser),
    limitIp('mfa-verify', RATE_LIMITS.mfaVerifyPerIp),
    async (req, res) => {
      const { code } = body(req, mfaVerifyBody);
      const issued = await mfa.completeMfaLogin(contextOf(req), code);
      setSessionCookies(res, issued);
      res.json({ mfaRequired: false });
    },
  );

  /** POST /api/auth/logout. Idempotent; also ends MFA-pending sessions. */
  r.post('/logout', async (req, res) => {
    await auth.logout(contextOf(req));
    clearSessionCookies(res);
    res.status(204).end();
  });

  /** POST /api/auth/password/forgot {email} -> 202, uniform. */
  r.post('/password/forgot', limitIp('forgot', RATE_LIMITS.forgotPerIp), async (req, res) => {
    const { email } = body(req, forgotPasswordBody);
    res.status(202).json(await auth.forgotPassword(contextOf(req), email));
  });

  /** POST /api/auth/password/reset {token, newPassword} */
  r.post('/password/reset', limitIp('reset', RATE_LIMITS.resetPerIp), async (req, res) => {
    const { token, newPassword } = body(req, resetPasswordBody);
    const out = await auth.resetPassword(contextOf(req), token, newPassword);
    // Any session this browser held was revoked by the reset; drop its cookies too.
    clearSessionCookies(res);
    res.json(out);
  });

  /** POST /api/auth/step-up {password?, code?} -> {stepUpUntil} */
  r.post(
    '/step-up',
    requireAuth,
    limitSession('step-up', RATE_LIMITS.stepUpPerSession),
    limitUser('step-up', RATE_LIMITS.stepUpPerUser),
    async (req, res) => {
      const input = body(req, stepUpBody);
      res.json(await mfa.stepUp(contextOf(req), input));
    },
  );

  return r;
}

// =============================================================================================
// /api/me
// =============================================================================================

/** Build the `/api/me` router. Every route requires a fully authenticated session. */
export function buildMeRouter(): Router {
  const r = Router();
  r.use(requireAuth);

  /** GET /api/me */
  r.get('/', async (req, res) => {
    res.json(await account.getProfile(contextOf(req)));
  });

  /** PATCH /api/me {fullName?, phone?} */
  r.patch('/', limitUser('profile-update', RATE_LIMITS.profileUpdatePerUser), async (req, res) => {
    const patch = body(req, updateProfileBody);
    res.json(await account.updateProfile(contextOf(req), patch));
  });

  /** POST /api/me/password {currentPassword, newPassword} (step-up) */
  r.post(
    '/password',
    requireStepUp,
    limitUser('password-change', RATE_LIMITS.passwordChangePerUser),
    async (req, res) => {
      const { currentPassword, newPassword } = body(req, changePasswordBody);
      res.json(await account.changePassword(contextOf(req), currentPassword, newPassword));
    },
  );

  /** GET /api/me/mfa -> {enabled, recoveryCodesRemaining} */
  r.get('/mfa', async (req, res) => {
    res.json(await mfa.mfaStatus(contextOf(req)));
  });

  /** POST /api/me/mfa/setup -> {otpauthUri, secret, expiresAt} (step-up) */
  r.post('/mfa/setup', requireStepUp, limitUser('mfa-manage', RATE_LIMITS.mfaManagePerUser), async (req, res) => {
    res.json(await mfa.startEnrollment(contextOf(req)));
  });

  /** POST /api/me/mfa/enable {code} -> {recoveryCodes} */
  r.post('/mfa/enable', limitUser('mfa-manage', RATE_LIMITS.mfaManagePerUser), async (req, res) => {
    const { code } = body(req, mfaEnableBody);
    res.json(await mfa.confirmEnrollment(contextOf(req), code));
  });

  /** POST /api/me/mfa/disable {code} (step-up) */
  r.post('/mfa/disable', requireStepUp, limitUser('mfa-manage', RATE_LIMITS.mfaManagePerUser), async (req, res) => {
    const { code } = body(req, mfaDisableBody);
    res.json(await mfa.disableMfa(contextOf(req), code));
  });

  /** POST /api/me/mfa/recovery-codes -> {recoveryCodes} (step-up) */
  r.post(
    '/mfa/recovery-codes',
    requireStepUp,
    limitUser('mfa-manage', RATE_LIMITS.mfaManagePerUser),
    async (req, res) => {
      res.json(await mfa.regenerateRecoveryCodes(contextOf(req)));
    },
  );

  /** GET /api/me/sessions?limit&cursor */
  r.get('/sessions', async (req, res) => {
    const q = queryParams(req, listQuery);
    res.json(await account.listSessions(contextOf(req), q));
  });

  /** POST /api/me/sessions/revoke-others */
  r.post(
    '/sessions/revoke-others',
    limitUser('session-manage', RATE_LIMITS.sessionManagePerUser),
    async (req, res) => {
      res.json(await account.revokeOtherSessions(contextOf(req)));
    },
  );

  /** DELETE /api/me/sessions/:id */
  r.delete('/sessions/:id', limitUser('session-manage', RATE_LIMITS.sessionManagePerUser), async (req, res) => {
    const { id } = params(req, sessionIdParams);
    const out = await account.revokeOwnSession(contextOf(req), id);
    if (out.current) clearSessionCookies(res);
    res.status(204).end();
  });

  /** GET /api/me/security-events?limit&cursor */
  r.get('/security-events', async (req, res) => {
    const q = queryParams(req, listQuery);
    res.json(await account.listSecurityEvents(contextOf(req), q));
  });

  return r;
}
