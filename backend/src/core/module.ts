import type { Router } from 'express';

export interface Mount {
  basePath: string;
  router: Router;
}

export interface Job {
  name: string;
  intervalMs: number;
  run: () => Promise<void>;
}

export interface ModuleDef {
  name: string;
  mounts: Mount[];
  jobs?: Job[];
}
