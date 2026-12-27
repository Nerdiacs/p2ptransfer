import os from 'node:os';

export const defaultWorkers = os.availableParallelism();
export const defaultBasePort = 18181;

export function positiveIntFromEnv(name, value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return parsed;
}
