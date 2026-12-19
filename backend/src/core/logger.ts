import pino from 'pino';

/**
 * Structured logger with aggressive redaction. Never log secrets, tokens, PANs,
 * passwords, TOTP codes or full request bodies.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-csrf-token"]',
      'res.headers["set-cookie"]',
      '*.password',
      '*.newPassword',
      '*.currentPassword',
      '*.totp',
      '*.code',
      '*.pan',
      '*.cvv',
      '*.ssn',
      '*.taxId',
    ],
    censor: '[REDACTED]',
  },
});
