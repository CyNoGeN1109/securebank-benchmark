/**
 * Cards module: debit and virtual card issuance and lifecycle, spending controls, PINs, PAN
 * reveal, and the card processor webhook (authorizations, reversals, clearing, refunds).
 */

import type { ModuleDef } from '../../core/module.js';
import { cardsRouter } from './routes.js';
import { webhookRouter } from './webhook.js';

export const module: ModuleDef = {
  name: 'cards',
  mounts: [
    { basePath: '/api/cards', router: cardsRouter() },
    { basePath: '/api/webhooks/cards', router: webhookRouter() },
  ],
};
