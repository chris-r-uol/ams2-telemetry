/**
 * Slip angle through a corner: how far the car points away from where it's
 * going. A few degrees is the tyres working. Well past what this car usually
 * reaches at the limit, it's sliding more than gripping, and that costs speed.
 *
 * The angle comes from the car's own sideways and forwards velocity, so it's
 * the whole car's slip, not one tyre's. It has no direction here: a slide is a
 * slide whichever way the nose points.
 */
import type { LapTrace } from '../model/types.ts';
import { bodySlipAngle } from './chassis.ts';

export const SLIP = {
  /** Below this speed the angle means little (the pit lane, a spin coming to rest), m/s. As in the chassis analysis. */
  minSpeed: 12,
  /** Metres either side of the slowest point that count as mid-corner. As in the balance phases. */
  mid: 15,
  /** A peak this many times the car's usual limit is a slide, not the tyres working. */
  slide: 1.5,
  /** Peaks closer than this to each other are the same, degrees. */
  same: 1,
} as const;

export type SlipPhase = 'entry' | 'mid' | 'exit';

export interface SlipSummary {
  /** The most the car pointed away from its path, degrees. */
  peak: number;
  /** Where that was, metres into the lap. */
  peakAt: number;
  phase: SlipPhase;
  /** Metres of the corner spent past the car's usual limit. Zero when the limit isn't known. */
  beyond: number;
}

/**
 * Slip angle on a distance grid: the most it reached within each `step` metres, from
 * `from` to `to`, in degrees. The most, not the average, so a snap that lasts a few
 * samples still shows. Null where the lap has nothing to say.
 */
export function slipAngleProfile(
  trace: LapTrace,
  velocityAxesSwapped: boolean,
  from: number,
  to: number,
  step: number,
): (number | null)[] {
  const points = Math.max(0, Math.floor((to - from) / step) + 1);
  const out = new Array<number | null>(points).fill(null);
  const n = trace.t.length;
  // Laps saved before the car's own velocity was recorded don't have it.
  if (trace.vLat?.length !== n || trace.vLon?.length !== n) return out;
  for (let i = 0; i < n; i++) {
    const index = Math.round((trace.d[i] - from) / step);
    if (index < 0 || index >= points || !(trace.speed[i] >= SLIP.minSpeed)) continue;
    const angle = bodySlipAngle(trace.vLat[i], trace.vLon[i], velocityAxesSwapped);
    const seen = out[index];
    if (Number.isFinite(angle) && (seen === null || angle > seen)) out[index] = angle;
  }
  return out;
}

/** The peak through a corner, where it came, and how long the car spent past its usual limit. */
export function summariseSlip(
  slip: readonly (number | null)[],
  from: number,
  step: number,
  apex: number,
  limit: number | null,
): SlipSummary | null {
  let peakIndex = -1;
  let beyond = 0;
  slip.forEach((angle, i) => {
    if (angle === null) return;
    if (peakIndex < 0 || angle > slip[peakIndex]!) peakIndex = i;
    if (limit !== null && angle > limit) beyond += step;
  });
  if (peakIndex < 0) return null;
  const peakAt = from + peakIndex * step;
  return {
    peak: slip[peakIndex]!,
    peakAt,
    phase: peakAt < apex - SLIP.mid ? 'entry' : peakAt > apex + SLIP.mid ? 'exit' : 'mid',
    beyond,
  };
}
