/**
 * Mid-lap coaching. Reports each corner the moment you've driven it (time,
 * balance, grip events, what to change), keeps a plan for the corners ahead
 * from your best runs, and tracks balance while you're cornering.
 */
import {
  analyseRun,
  bodySlipAngle,
  calibrate,
  incidentMask,
  incidentRanges,
  neutralSteering,
  type ChannelAvailability,
  type ChassisCalibration,
  type RunAnalysis,
} from '../shared/analysis/chassis.ts';
import { tipsForCorner } from '../shared/analysis/coach.ts';
import type { Corner } from '../shared/analysis/corners.ts';
import { CORNER_STEP, cornerGripRun, cornerStart, gripEnvelope, type GripEnvelope } from '../shared/analysis/grip.ts';
import { cornerPedals, fullThrottleShare } from '../shared/analysis/pedals.ts';
import { cornerMetrics } from '../shared/analysis/metrics.ts';
import { lapLength, resampleByDistance, valueAt, type ResampledLap } from '../shared/analysis/resample.ts';
import { slipAngleProfile } from '../shared/analysis/slip.ts';
import { coachableLaps, type AnalysedLap } from '../shared/analysis/session.ts';
import type {
  CornerPlan,
  CornerProfile,
  CornerReport,
  LapFeedback,
  LapPedals,
  LapSummary,
  LapTrace,
  LiveCoachFrame,
  LiveEvent,
  LiveInsights,
} from '../shared/model/types.ts';
import type { AnalysisService } from './analysis-service.ts';
import type { SessionManager } from './session-manager.ts';
import type { Tick } from './telemetry/hub.ts';

/** Laps kept for calibrating steering and wheel radius. */
const CALIBRATION_LAPS = 6;
/** Per-tick smoothing of the live balance reading (~0.1 s at 60 Hz). */
const BALANCE_SMOOTHING = 0.15;
/** Ticks without cornering before the balance reading clears. */
const STRAIGHT_TICKS = 20;
/** Profiles line up point for point with grip runs, which stop at the corner's exit. */
const PROFILE_STEP = CORNER_STEP;
/** How far past a corner's exit its profile may run while the wheel is still turning, metres. */
export const PROFILE_TAIL = 150;
/** The wheel counts as straight within this share of the corner's most lock (and at least 2% of full lock)… */
const STRAIGHT_SHARE = 0.15;
/** …for this far, metres. */
const STRAIGHT_FOR = 10;

/** Index of the first sample at or after `distance`. */
function firstAtOrAfter(d: readonly number[], distance: number): number {
  let lo = 0;
  let hi = d.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (d[mid] < distance) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Where a corner's profile ends. At its exit if the wheel is straight there; otherwise once
 * the wheel has been straight for `STRAIGHT_FOR` metres, so a long corner's unwinding is
 * drawn in full. Never more than `PROFILE_TAIL` past the exit, nor into the next corner.
 * Null while the car is still turning and neither limit has been reached on this trace.
 */
export function profileEnd(corner: Corner, trace: Pick<LapTrace, 'd' | 'steering'>): number | null {
  const { d, steering } = trace;
  const limit = Math.max(corner.exit, Math.min(corner.exit + PROFILE_TAIL, corner.ranges[0]?.[1] ?? corner.exit));
  const exitAt = firstAtOrAfter(d, corner.exit);
  if (exitAt >= d.length) return null;
  let peak = 0;
  for (let i = firstAtOrAfter(d, corner.entry); i < exitAt; i++) peak = Math.max(peak, Math.abs(steering[i]));
  const straight = Math.max(0.02, peak * STRAIGHT_SHARE);
  if (Math.abs(steering[exitAt]) <= straight) return corner.exit;
  let straightFrom: number | null = null;
  for (let i = exitAt; i < d.length; i++) {
    if (d[i] >= limit) return limit;
    if (Math.abs(steering[i]) > straight) straightFrom = null;
    else if (straightFrom === null) straightFrom = d[i];
    else if (d[i] - straightFrom >= STRAIGHT_FOR) return d[i];
  }
  return null;
}

export class LiveCoach {
  private readonly manager: SessionManager;
  private readonly analysis: AnalysisService;
  private readonly listeners = new Set<(insights: LiveInsights) => void>();
  private recentLaps: { summary: LapSummary; trace: LapTrace }[] = [];
  private calibration: { availability: ChannelAvailability; calibration: ChassisCalibration } | null = null;
  private grip: GripEnvelope | null = null;
  /** Slip angle round each completed lap, every `PROFILE_STEP` metres from the line, by lap number. */
  private slipByLap = new Map<number, (number | null)[]>();
  private sessionId: string | null = null;
  private lap = -1;
  private done = new Set<number>();
  private previous: { lap: number; done: Set<number> } | null = null;
  private reports: CornerReport[] = [];
  private events: LiveEvent[] = [];
  private lastCorner: CornerReport | null = null;
  private plans: CornerPlan[] = [];
  private idealLapTime: number | null = null;
  private lapPedals: LapPedals | null = null;
  private balance: number | null = null;
  private straightTicks = 0;

  constructor(manager: SessionManager, analysis: AnalysisService) {
    this.manager = manager;
    this.analysis = analysis;
    manager.onSession((session) => {
      if (session.id !== this.sessionId) this.resetSession(session.id);
    });
    manager.onReset(() => this.resetSession(null));
    manager.onTickProcessed((tick) => this.handleTick(tick));
    manager.onLap((summary, feedback, trace) => this.handleLap(summary, feedback, trace));
  }

  onInsights(listener: (insights: LiveInsights) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  insights(): LiveInsights {
    return {
      sessionId: this.sessionId,
      lap: this.lap,
      balanceReady: this.calibration?.calibration.steerPerCurvature != null,
      gripReady: this.calibration?.calibration.wheelRadius.some((r) => r !== null) ?? false,
      corners: this.manager.corners.map((c) => ({
        cornerId: c.id,
        corner: c.name,
        timeDelta: this.reports.find((r) => r.cornerId === c.id)?.timeDelta ?? null,
        done: this.done.has(c.id),
      })),
      lastCorner: this.lastCorner,
      events: this.events,
      plans: this.plans,
      idealLapTime: this.idealLapTime,
      lapPedals: this.lapPedals,
    };
  }

  frame(): LiveCoachFrame {
    const d = this.manager.lapDistance;
    const length = this.manager.session?.track.length ?? 0;
    const ahead = (x: number) => (x >= d ? x - d : length > 0 ? x + length - d : null);
    const upcoming = this.plans.find((p) => p.apex > d + 5 && !this.done.has(p.cornerId));
    const next = upcoming ?? this.plans[0] ?? null;
    const wrapped = next !== null && upcoming === undefined;
    let brakeIn: number | null = null;
    if (next?.bestBrakePoint != null) {
      brakeIn = wrapped ? ahead(next.bestBrakePoint) : next.bestBrakePoint > d ? next.bestBrakePoint - d : null;
    }
    return {
      balance: this.balance,
      currentCornerId: this.plans.find((p) => d >= p.entry && d <= p.exit)?.cornerId ?? null,
      nextCornerId: next?.cornerId ?? null,
      toApex: next ? (wrapped ? ahead(next.apex) : next.apex - d) : null,
      brakeIn,
    };
  }

  private resetSession(sessionId: string | null): void {
    this.sessionId = sessionId;
    this.recentLaps = [];
    this.calibration = null;
    this.grip = null;
    this.slipByLap = new Map();
    this.lap = -1;
    this.done = new Set();
    this.previous = null;
    this.reports = [];
    this.events = [];
    this.lastCorner = null;
    this.plans = [];
    this.idealLapTime = null;
    this.lapPedals = null;
    this.balance = null;
    this.emit();
  }

  private handleTick(tick: Tick): void {
    if (tick.lap !== this.lap) {
      this.previous = this.lap >= 0 ? { lap: this.lap, done: this.done } : null;
      this.lap = tick.lap;
      this.done = new Set();
      this.reports = [];
      this.events = [];
      this.emit();
    }
    this.updateBalance(tick);

    const d = this.manager.lapDistance;
    const trace = this.manager.currentTrace;
    if (!trace) return;
    for (const corner of this.manager.corners) {
      // Report once, just after the exit, or once the wheel is straight again in a long corner.
      // Don't report corners far behind if we joined mid-lap.
      if (this.done.has(corner.id) || d < corner.exit || d - corner.exit > PROFILE_TAIL + 150) continue;
      const end = profileEnd(corner, trace);
      if (end === null || d < end) continue;
      this.done.add(corner.id);
      this.report(corner, trace, tick.lap, true, end);
    }
  }

  private handleLap(summary: LapSummary, feedback: LapFeedback, trace: LapTrace): void {
    // A corner just before the line can finish after the lap counter has already ticked over.
    const previous = this.previous;
    if (previous && previous.lap === summary.lap && trace.d.length) {
      const lastD = trace.d[trace.d.length - 1];
      for (const corner of this.manager.corners) {
        if (previous.done.has(corner.id) || corner.apex >= lastD) continue;
        previous.done.add(corner.id);
        // The lap ended while the wheel was still turning: the profile stops at the line.
        const end = profileEnd(corner, trace) ?? Math.max(corner.exit, Math.min(lastD, corner.exit + PROFILE_TAIL));
        this.report(corner, trace, summary.lap, false, end);
      }
    }

    if (summary.kind !== 'partial') {
      const lap = this.manager.analysedLaps.find((l) => l.summary.lap === summary.lap);
      const best = coachableLaps(this.manager.analysedLaps).reduce<AnalysedLap | null>(
        (fastest, l) => (!fastest || l.summary.lapTime! < fastest.summary.lapTime! ? l : fastest),
        null,
      );
      this.lapPedals = lap
        ? {
            lap: summary.lap,
            fullThrottle: fullThrottleShare(lap.resampled),
            bestLap: best?.summary.lap ?? null,
            bestFullThrottle: best ? fullThrottleShare(best.resampled) : null,
          }
        : null;
      this.recentLaps = [...this.recentLaps, { summary, trace }].slice(-CALIBRATION_LAPS);
      this.calibration = calibrate(this.recentLaps);
      const { impactG, velocityAxesSwapped } = this.calibration.calibration;
      this.grip = gripEnvelope(
        this.recentLaps.map((l) => l.trace),
        this.recentLaps.map((l) => incidentMask(l.trace, impactG, velocityAxesSwapped)),
      );
      // Kept for every lap, not just the recent ones: your best run through a corner may be a long way back.
      if (this.calibration.availability.slipAngle && trace.d.length) {
        this.slipByLap.set(summary.lap, slipAngleProfile(trace, velocityAxesSwapped, 0, trace.d[trace.d.length - 1], PROFILE_STEP));
      }
    }
    this.rebuildPlans(feedback);
    this.emit();
  }

  private updateBalance(tick: Tick): void {
    const cal = this.calibration?.calibration ?? null;
    const need = cal ? neutralSteering(cal, tick.yawRate, tick.speed) : NaN;
    // Steering already the other way without a slide is a change of direction, not balance.
    const changingDirection =
      cal !== null &&
      cal.slideSlipAngle !== null &&
      tick.steering * need < 0 &&
      bodySlipAngle(tick.vLat, tick.vLon, cal.velocityAxesSwapped) < cal.slideSlipAngle;
    if (!(Math.abs(need) >= 0.03) || changingDirection) {
      if (++this.straightTicks > STRAIGHT_TICKS) this.balance = null;
      return;
    }
    this.straightTicks = 0;
    const ratio = Math.max(-1, Math.min(1, ((tick.steering - need) * Math.sign(need)) / Math.abs(need)));
    this.balance = this.balance === null ? ratio : this.balance + (ratio - this.balance) * BALANCE_SMOOTHING;
  }

  /** Distance ranges of this lap near a spin or contact. */
  private incidentsIn(trace: LapTrace): [number, number][] {
    if (!this.calibration) return [];
    const { impactG, velocityAxesSwapped } = this.calibration.calibration;
    return incidentRanges(trace, impactG, velocityAxesSwapped);
  }

  /** Your fastest run through a corner this session, from braking zone to exit. */
  private bestRun(corner: Corner, excludeLap: number): { lap: AnalysedLap; time: number } | null {
    let best: { lap: AnalysedLap; time: number } | null = null;
    for (const lap of coachableLaps(this.manager.analysedLaps)) {
      if (lap.summary.lap === excludeLap) continue;
      const time = through(lap.resampled, corner);
      if (Number.isFinite(time) && (!best || time < best.time)) best = { lap, time };
    }
    return best;
  }

  /** `end` is where the profile stops: the corner's exit, or further on if the wheel was still turning there. */
  private report(corner: Corner, trace: LapTrace, lap: number, current: boolean, end: number): void {
    const run = resampleByDistance(trace);
    if (run.t.length < 10 || lapLength(run) < corner.exit) return;
    const runTime = through(run, corner);
    const reference = this.manager.reference?.resampled ?? null;
    const timed = current ? this.manager.timedLap : true;
    const best = this.bestRun(corner, lap);
    const metrics = cornerMetrics(run, corner);
    const bestMetrics = best ? cornerMetrics(best.lap.resampled, corner) : null;
    const vsBest = best ? runTime - best.time : null;
    const [tip] =
      bestMetrics && vsBest !== null ? tipsForCorner(corner, metrics, bestMetrics, vsBest, best!.lap.summary.lap) : [];
    const chassis = this.calibration
      ? analyseRun(trace, corner, this.calibration.availability, this.calibration.calibration, lap)
      : null;
    // Slip angle on the profile's points: this run from the lap being driven, your best run from when it was.
    const from = cornerStart(corner);
    const slip = this.calibration?.availability.slipAngle
      ? slipAngleProfile(trace, this.calibration.calibration.velocityAxesSwapped, from, end, PROFILE_STEP)
      : null;
    const bestSlip = (best && this.slipByLap.get(best.lap.summary.lap)?.slice(Math.round(from / PROFILE_STEP))) ?? null;
    const events: LiveEvent[] = (chassis?.events ?? []).map((e) => ({
      kind: e.kind,
      wheel: e.wheel,
      corner: corner.name,
      distance: e.distance,
      until: e.until,
      duration: e.duration,
      peak: e.peak,
      lap,
    }));

    const report: CornerReport = {
      lap,
      cornerId: corner.id,
      corner: corner.name,
      timeDelta: reference && timed ? runTime - through(reference, corner) : null,
      vsBest,
      bestLap: best?.lap.summary.lap ?? null,
      phases: chassis && this.calibration?.calibration.steerPerCurvature != null ? chassis.phases : null,
      minSpeed: metrics.minSpeed,
      bestMinSpeed: bestMetrics?.minSpeed ?? null,
      brakeEarlierBy:
        metrics.brakePoint !== null && bestMetrics?.brakePoint != null ? bestMetrics.brakePoint - metrics.brakePoint : null,
      throttleLaterBy:
        metrics.throttlePoint !== null && bestMetrics?.throttlePoint != null
          ? metrics.throttlePoint - bestMetrics.throttlePoint
          : null,
      exitSpeed: metrics.exitSpeed,
      bestExitSpeed: bestMetrics?.exitSpeed ?? null,
      slipAngle: chassis?.slipAngle ?? null,
      slipLimit: this.calibration?.calibration.slideSlipAngle ?? null,
      events,
      tip: tip ?? null,
      profile: profileFor(corner, end, run, best?.lap.resampled ?? null, chassis, metrics.brakePoint, bestMetrics?.brakePoint ?? null, slip, bestSlip),
      grip: this.grip
        ? {
            run: cornerGripRun(this.grip, corner, run, this.incidentsIn(trace)),
            best: best ? cornerGripRun(this.grip, corner, best.lap.resampled) : null,
          }
        : null,
      pedals: {
        run: cornerPedals(run, corner, cornerStart(corner)),
        best: best ? cornerPedals(best.lap.resampled, corner, cornerStart(corner)) : null,
      },
    };

    if (current) {
      this.reports.push(report);
      this.events = [...this.events, ...events];
    }
    this.lastCorner = report;
    this.emit();
  }

  private rebuildPlans(feedback: LapFeedback): void {
    const session = this.sessionId ? this.analysis.insights(this.sessionId) : null;
    this.idealLapTime = session?.insights.idealLapTime ?? null;
    const habits = session?.insights.habits ?? [];
    const focus = session?.insights.focus ?? [];
    this.plans = this.manager.corners.map((corner) => {
      const best = this.bestRun(corner, -1);
      const bestMetrics = best ? cornerMetrics(best.lap.resampled, corner) : null;
      return {
        cornerId: corner.id,
        corner: corner.name,
        entry: corner.entry,
        apex: corner.apex,
        exit: corner.exit,
        bestLap: best?.lap.summary.lap ?? null,
        bestBrakePoint: bestMetrics?.brakePoint ?? null,
        bestMinSpeed: bestMetrics?.minSpeed ?? null,
        tip: feedback.tips.find((t) => t.cornerId === corner.id) ?? focus.find((t) => t.cornerId === corner.id) ?? null,
        habit: habits.find((h) => h.cornerId === corner.id) ?? null,
      };
    });
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const insights = this.insights();
    for (const listener of this.listeners) listener(insights);
  }
}

/** Seconds from a corner's braking zone to its exit. */
function through(lap: ResampledLap, corner: Corner): number {
  return valueAt(lap, 't', corner.exit) - valueAt(lap, 't', corner.entry);
}

function profileFor(
  corner: Corner,
  end: number,
  run: ResampledLap,
  best: ResampledLap | null,
  chassis: RunAnalysis | null,
  brakeAt: number | null,
  bestBrakeAt: number | null,
  slipRun: (number | null)[] | null,
  slipBest: (number | null)[] | null,
): CornerProfile {
  const from = cornerStart(corner);
  const slip: (number | null)[] = [];
  const bestSlip: (number | null)[] = [];
  const speed: (number | null)[] = [];
  const bestSpeed: (number | null)[] = [];
  const balance: (number | null)[] = [];
  const throttle: (number | null)[] = [];
  const brake: (number | null)[] = [];
  const bestThrottle: (number | null)[] = [];
  const bestBrake: (number | null)[] = [];
  const steering: (number | null)[] = [];
  const bestSteering: (number | null)[] = [];
  const x: (number | null)[] = [];
  const z: (number | null)[] = [];
  const bestX: (number | null)[] = [];
  const bestZ: (number | null)[] = [];
  const pedal = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : null);
  const finite = (value: number) => (Number.isFinite(value) ? value : null);
  let j = 0;
  for (let d = from; d <= end; d += PROFILE_STEP) {
    speed.push(valueAt(run, 'speed', d));
    bestSpeed.push(best ? valueAt(best, 'speed', d) : null);
    throttle.push(pedal(valueAt(run, 'throttleIn', d)));
    brake.push(pedal(valueAt(run, 'brake', d)));
    bestThrottle.push(best ? pedal(valueAt(best, 'throttleIn', d)) : null);
    bestBrake.push(best ? pedal(valueAt(best, 'brake', d)) : null);
    steering.push(finite(valueAt(run, 'steering', d)));
    bestSteering.push(best ? finite(valueAt(best, 'steering', d)) : null);
    x.push(finite(valueAt(run, 'x', d)));
    z.push(finite(valueAt(run, 'z', d)));
    bestX.push(best ? finite(valueAt(best, 'x', d)) : null);
    bestZ.push(best ? finite(valueAt(best, 'z', d)) : null);
    slip.push(slipRun?.[speed.length - 1] ?? null);
    bestSlip.push(slipBest?.[speed.length - 1] ?? null);
    if (chassis && chassis.d.length) {
      while (j < chassis.d.length - 1 && Math.abs(chassis.d[j + 1] - d) <= Math.abs(chassis.d[j] - d)) j++;
      const value = chassis.balance[j];
      balance.push(Math.abs(chassis.d[j] - d) <= 4 && Number.isFinite(value) ? value : null);
    } else {
      balance.push(null);
    }
  }
  return {
    from,
    step: PROFILE_STEP,
    speed,
    bestSpeed,
    balance,
    throttle,
    brake,
    bestThrottle,
    bestBrake,
    steering,
    bestSteering,
    x,
    z,
    bestX,
    bestZ,
    slip,
    bestSlip,
    apex: corner.apex,
    exit: corner.exit,
    brakeAt,
    bestBrakeAt,
  };
}
