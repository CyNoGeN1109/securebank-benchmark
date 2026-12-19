/**
 * /api/scheduled-transfers
 *
 *   GET    /             list own schedules
 *   POST   /             create a schedule (step-up for P2P/external)   [Idempotency-Key]
 *   GET    /:id          one schedule (owner only)
 *   DELETE /:id          cancel a schedule (owner only)
 *   POST   /:id/pause    pause an active schedule
 *   POST   /:id/resume   resume a paused schedule (step-up for P2P/external)
 */
import { Router } from 'express';
import { idempotencyKeyOf } from '../../../core/idempotency.js';
import { requireAuth, requireRole } from '../../../core/auth.js';
import { rateLimit } from '../../../core/rateLimit.js';
import { body, idParam, params, queryParams } from '../../../core/validate.js';
import { RATE_LIMITS } from '../constants.js';
import { actorOf, userKey } from '../context.js';
import { createScheduleSchema, listSchedulesQuery } from '../schemas.js';
import {
  cancelSchedule,
  createSchedule,
  getSchedule,
  listSchedules,
  pauseSchedule,
  resumeSchedule,
} from '../services/scheduler.js';

export function scheduledRouter(): Router {
  const r = Router();
  r.use(requireAuth, requireRole('customer'));

  r.get('/', async (req, res) => {
    res.json(await listSchedules(actorOf(req), queryParams(req, listSchedulesQuery)));
  });

  r.post(
    '/',
    rateLimit(
      'payments-schedule-create',
      RATE_LIMITS.scheduleCreatePerHour.limit,
      RATE_LIMITS.scheduleCreatePerHour.windowSec,
      userKey,
    ),
    async (req, res) => {
      const key = idempotencyKeyOf(req);
      const input = body(req, createScheduleSchema);
      const r = await createSchedule(actorOf(req), key, input);
      if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
      res.status(r.status).json(r.body);
    },
  );

  r.get('/:id', async (req, res) => {
    const { id } = params(req, idParam);
    res.json(await getSchedule(actorOf(req), id.toLowerCase()));
  });

  r.delete('/:id', async (req, res) => {
    const { id } = params(req, idParam);
    res.json(await cancelSchedule(actorOf(req), id.toLowerCase()));
  });

  r.post('/:id/pause', async (req, res) => {
    const { id } = params(req, idParam);
    res.json(await pauseSchedule(actorOf(req), id.toLowerCase()));
  });

  r.post('/:id/resume', async (req, res) => {
    const { id } = params(req, idParam);
    res.json(await resumeSchedule(actorOf(req), id.toLowerCase()));
  });

  return r;
}
