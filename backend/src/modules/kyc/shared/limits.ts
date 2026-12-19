/**
 * Central, reviewed limits for the kyc module. Every bound that protects storage,
 * the database or downstream reviewers lives here so it can be audited in one place.
 */
export const LIMITS = {
  documents: {
    /** Hard cap for a single uploaded document, enforced by the body parser AND the service. */
    maxBytes: 8 * 1024 * 1024,
    /** Anything smaller cannot be a meaningful identity document and is rejected. */
    minBytes: 64,
    /** Maximum number of non-deleted documents a single customer may hold. */
    maxActivePerUser: 10,
    /** Upload attempts (successful or not) per user per window. */
    uploadRateLimit: 15,
    uploadRateWindowSec: 600,
    /** Downloads per user per window (protects disk I/O and limits scraping of a stolen session). */
    downloadRateLimit: 60,
    downloadRateWindowSec: 600,
  },
  kyc: {
    minAgeYears: 18,
    maxAgeYears: 125,
    submitRateLimit: 5,
    submitRateWindowSec: 3600,
  },
  support: {
    maxOpenTicketsPerCustomer: 5,
    maxMessagesPerTicket: 200,
    createRateLimit: 10,
    createRateWindowSec: 3600,
    messageRateLimit: 60,
    messageRateWindowSec: 3600,
    subjectMin: 3,
    subjectMax: 150,
    bodyMax: 5000,
  },
  notifications: {
    drainBatchSize: 100,
    maxDeliveryAttempts: 5,
    /** Outbox rows older than this are never attempted again. */
    maxDeliveryAgeHours: 72,
  },
  review: {
    viewRateLimit: 120,
    viewRateWindowSec: 3600,
  },
} as const;
