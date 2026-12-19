import type { ModuleDef } from '../../core/module.js';
import { documentsRouter } from './documents/routes.js';
import { kycRouter } from './kyc/routes.js';
import { outboxDrainJob } from './notifications/outboxJob.js';
import { notificationsRouter } from './notifications/routes.js';
import { reviewRouter } from './review/routes.js';
import { supportRouter, supportStaffRouter } from './support/routes.js';

/**
 * KYC module: customer due diligence, identity documents, in-app notifications and support.
 *
 * Mount order matters: the more specific staff/review prefixes are mounted before their
 * customer-facing parents so they are matched first.
 *
 *   /api/kyc/review               compliance review (compliance, admin)
 *   /api/kyc                      customer KYC status / submit
 *   /api/documents                customer identity documents
 *   /api/notifications            in-app inbox
 *   /api/support-tickets/staff    support console (support, compliance, admin)
 *   /api/support-tickets          customer support tickets
 *
 * Jobs: notification outbox drain for email/sms.
 */
export const module: ModuleDef = {
  name: 'kyc',
  mounts: [
    { basePath: '/api/kyc/review', router: reviewRouter() },
    { basePath: '/api/kyc', router: kycRouter() },
    { basePath: '/api/documents', router: documentsRouter() },
    { basePath: '/api/notifications', router: notificationsRouter() },
    { basePath: '/api/support-tickets/staff', router: supportStaffRouter() },
    { basePath: '/api/support-tickets', router: supportRouter() },
  ],
  jobs: [outboxDrainJob],
};
