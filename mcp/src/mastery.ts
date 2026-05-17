import { DEPTH_ORDER, MASTERY_HALF_LIFE_DAYS, type Depth } from './schema.js';

export function depthRank(d: Depth): number {
  return DEPTH_ORDER.indexOf(d);
}

export function maxDepth(a: Depth, b: Depth): Depth {
  return depthRank(a) >= depthRank(b) ? a : b;
}

export function decayedMastery(
  stored: number,
  lastReinforcedIso: string,
  nowMs: number = Date.now()
): number {
  const last = Date.parse(lastReinforcedIso);
  if (Number.isNaN(last)) return stored;
  const ageDays = Math.max(0, (nowMs - last) / (1000 * 60 * 60 * 24));
  const factor = Math.exp((-Math.LN2 * ageDays) / MASTERY_HALF_LIFE_DAYS);
  return clamp01(stored * factor);
}

export function applySignalDelta(
  storedMastery: number,
  lastReinforcedIso: string,
  delta: number,
  nowMs: number = Date.now()
): { mastery: number; lastReinforcedIso: string } {
  const decayed = decayedMastery(storedMastery, lastReinforcedIso, nowMs);
  return {
    mastery: clamp01(decayed + delta),
    lastReinforcedIso: new Date(nowMs).toISOString(),
  };
}

function clamp01(x: number): number {
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}
