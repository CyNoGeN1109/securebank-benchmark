/**
 * Auth module definition: authentication (`/api/auth`) and self-service account management
 * (`/api/me`).
 *
 * @module auth
 */
import type { ModuleDef } from '../../core/module.js';
import { purgeAuthArtifactsJob } from './jobs.js';
import { buildAuthRouter, buildMeRouter } from './routes.js';

export const module: ModuleDef = {
  name: 'auth',
  mounts: [
    { basePath: '/api/auth', router: buildAuthRouter() },
    { basePath: '/api/me', router: buildMeRouter() },
  ],
  jobs: [purgeAuthArtifactsJob],
};
