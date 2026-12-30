import type { PlanLimits } from "./limits.ts";
import type { Settings } from "./plans.ts";

export interface Consumer {
  maxRetries: number;
  deadLetterQueue?: string;
}

export interface Resources {
  services: string[];
  kv: Record<string, string>;
  r2: Record<string, string>;
  queues: Record<string, string>;
  consumers: Record<string, Consumer>;
  databases: Record<string, string>;
  objects: Record<string, string>;
  limits: PlanLimits;
  warnings: string[];
}

export interface InstallOptions {
  settings: Settings;
  resources: Resources;
  allowOutbound: boolean;
}
