/**
 * Mid-lap coaching against the demo car: corner reports as each corner is
 * finished, plans for the corners ahead, live balance and grip events.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AnalysisService } from '../src/server/analysis-service.ts';
import { DemoSimulator } from '../src/server/demo/simulator.ts';
import { LiveCoach, PROFILE_TAIL, profileEnd } from '../src/server/live-coach.ts';
import { SessionManager } from '../src/server/session-manager.ts';
import { SessionStore } from '../src/server/storage.ts';
import { TelemetryHub } from '../src/server/telemetry/hub.ts';
import { summariseSlip } from '../src/shared/analysis/slip.ts';
import { describeLockUps, describeSlip, lockUpMoments } from '../src/shared/format.ts';
import type { Corner } from '../src/shared/analysis/corners.ts';
import type { CornerReport } from '../src/shared/model/types.ts';

describe('live coach on the demo car', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ams2-coach-live-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const hub = new TelemetryHub();
  const store = new SessionStore(dir);
  const analysis = new AnalysisService(store);
  const manager = new SessionManager(hub, store, analysis, 'demo');
  const coach = new LiveCoach(manager, analysis);
  const reports: CornerReport[] = [];
  coach.onInsights((insights) => {
    if (insights.lastCorner && reports.at(-1) !== insights.lastCorner) reports.push(insights.lastCorner);
  });
  const demo = new DemoSimulator((bytes) => hub.ingest(bytes), { seed: 11 });

  // Four laps to learn from, then most of the way round lap 5.
  demo.runLaps(4);
  const balanceReadings: number[] = [];
  for (let i = 0; i < 140; i++) {
    demo.runFor(0.5);
    const reading = coach.frame().balance;
    if (reading !== null) balanceReadings.push(reading);
  }
  const insights = coach.insights();
  const apexOf = (corner: number) => demo.corners[corner].apexIndex * demo.track.step;
  const nameOf = (corner: number) =>
    manager.corners.reduce((best, c) => (Math.abs(c.apex - apexOf(corner)) < Math.abs(best.apex - apexOf(corner)) ? c : best)).name;

  it('reports each corner of the lap as it is finished', () => {
    expect(insights.lap).toBe(5);
    const done = insights.corners.filter((c) => c.done);
    expect(done.length).toBeGreaterThanOrEqual(5);
    expect(done.every((c) => c.timeDelta !== null)).toBe(true);
    const last = insights.lastCorner!;
    expect(last.lap).toBe(5);
    expect(last.bestLap).not.toBeNull();
    expect(last.phases).not.toBeNull();
    expect(last.profile.speed.length).toBeGreaterThan(20);
    expect(last.profile.balance.some((v) => v !== null)).toBe(true);
    expect(last.profile.throttle).toHaveLength(last.profile.speed.length);
    expect(last.profile.steering).toHaveLength(last.profile.speed.length);
    expect(last.profile.bestSteering.some((v) => v !== null && v !== 0)).toBe(true);
    expect(last.profile.x.every((v) => v !== null) && last.profile.bestZ.every((v) => v !== null)).toBe(true);
    expect([...last.profile.throttle, ...last.profile.brake].every((v) => v === null || (v >= 0 && v <= 1))).toBe(true);
  });

  it('reads brake and throttle technique through the corner, and how much of the lap was flat out', () => {
    const last = insights.lastCorner!;
    expect(last.profile.bestThrottle).toHaveLength(last.profile.speed.length);
    expect(last.pedals.best).not.toBeNull();
    const withBraking = reports.filter((r) => r.pedals.run.brake !== null);
    expect(withBraking.length).toBeGreaterThan(0);
    for (const r of withBraking) {
      const b = r.pedals.run.brake!;
      expect(b.peak).toBeGreaterThan(0.1);
      expect(b.toPeak).toBeGreaterThanOrEqual(0);
      expect(b.off).toBeGreaterThan(b.start);
    }
    expect(reports.some((r) => r.pedals.run.throttle.toFull !== null)).toBe(true);
    expect(insights.lapPedals?.lap).toBe(4);
    expect(insights.lapPedals?.fullThrottle).toBeGreaterThan(0.2);
    expect(insights.lapPedals?.fullThrottle).toBeLessThan(1);
  });

  it('measures grip used through the corner, for this run and the best run', () => {
    const grip = insights.lastCorner!.grip!;
    expect(grip).not.toBeNull();
    // Grip is measured through the corner itself: the profile's points up to the exit.
    const { from, step, exit } = insights.lastCorner!.profile;
    expect(grip.run.use).toHaveLength(Math.floor((exit - from) / step + 1e-9) + 1);
    expect(grip.best).not.toBeNull();
    for (const summary of [grip.run.summary, grip.best!.summary]) {
      expect(summary.use).toBeGreaterThan(0.4);
      expect(summary.use).toBeLessThanOrEqual(1);
    }
    expect(grip.run.lat.some((v) => v !== null && Math.abs(v) > 0.5)).toBe(true);
  });

  it('keeps a plan for the corners ahead, built from your best runs', () => {
    expect(insights.plans).toHaveLength(manager.corners.length);
    expect(insights.plans.every((p) => p.bestLap !== null)).toBe(true);
    expect(insights.plans.some((p) => p.bestBrakePoint !== null)).toBe(true);
    const frame = coach.frame();
    expect(frame.nextCornerId).not.toBeNull();
    expect(frame.toApex!).toBeGreaterThan(0);
  });

  it('spots the front lock-up this lap as it happens', () => {
    // planFor(4) locks a front wheel braking into the demo's late-braking corner.
    const lockUps = insights.events.filter((e) => e.kind === 'lock-up');
    expect(lockUps.length).toBeGreaterThanOrEqual(1);
    expect(lockUps.every((e) => e.wheel === 'FL' && e.corner === nameOf(demo.habits.lateBraking))).toBe(true);
  });

  it('gives each lock-up its extent, so the brake trace can shade where it happened', () => {
    const report = reports.find((r) => r.events.some((e) => e.kind === 'lock-up'));
    expect(report, 'a corner report with a lock-up').toBeDefined();
    const { from, step, speed, apex } = report!.profile;
    const end = from + step * (speed.length - 1);
    for (const e of report!.events.filter((e) => e.kind === 'lock-up')) {
      expect(e.until).toBeGreaterThanOrEqual(e.distance);
      expect(e.duration).toBeGreaterThan(0);
      expect(e.peak).toBeLessThan(-0.15);
      // Inside the stretch the corner's pedal traces cover.
      expect(e.distance).toBeGreaterThanOrEqual(from);
      expect(e.until).toBeLessThanOrEqual(end);
    }
    const text = describeLockUps(lockUpMoments(report!.events), apex);
    expect(text?.detail).toMatch(/^front left, .* before the apex$/);
  });

  it('draws slip angle through the corner, against your best run and the car’s usual limit', () => {
    const last = insights.lastCorner!;
    expect(last.slipLimit!).toBeGreaterThan(0);
    expect(last.profile.slip).toHaveLength(last.profile.speed.length);
    expect(last.profile.bestSlip).toHaveLength(last.profile.speed.length);
    expect(last.profile.slip.some((v) => v !== null && v > 0)).toBe(true);
    expect(last.profile.bestSlip.some((v) => v !== null && v > 0)).toBe(true);
    const summary = summariseSlip(last.profile.slip, last.profile.from, last.profile.step, last.profile.apex, last.slipLimit)!;
    expect(summary.peak).toBeCloseTo(last.slipAngle!, 0);
  });

  it('reads live balance while cornering, including understeer', () => {
    expect(balanceReadings.length).toBeGreaterThan(10);
    expect(balanceReadings.some((v) => v > 0.12)).toBe(true);
  });

  it('reports the snap oversteer at the last corner once the lap ends', () => {
    // Lap 5 also has the snap-oversteer habit on the corner just before the line.
    demo.runLaps(1);
    demo.runFor(2);
    const snap = reports.find((r) => r.lap === 5 && r.corner === nameOf(demo.habits.coasting));
    expect(snap, 'report for the last corner of lap 5').toBeDefined();
    expect(snap!.phases?.exit.verdict === 'oversteer' || snap!.events.some((e) => e.kind === 'oversteer')).toBe(true);
    // The snap shows as slip angle well past what the car usually reaches, after the apex.
    const { slip, from, step, apex } = snap!.profile;
    const sideways = summariseSlip(slip, from, step, apex, snap!.slipLimit)!;
    expect(sideways.peak).toBeGreaterThan(snap!.slipLimit! * 1.5);
    expect(sideways.peakAt).toBeGreaterThan(apex);
    expect(sideways.beyond).toBeGreaterThan(10);
    expect(describeSlip(sideways, null, snap!.slipLimit)).toMatch(/^Slid to /);
    expect(coach.insights().lap).toBe(6);
  });
});

describe('where a corner profile ends', () => {
  // A corner from 100 m, slowest at 200 m, its exit measured at 320 m; the next corner starts at 600 m.
  const corner: Corner = { id: 1, name: 'T1', entry: 100, apex: 200, exit: 320, ranges: [[100, 600]], minSpeed: 20, direction: 'right' };
  /** A trace every metre to `to`, with the wheel at `lock` up to `unwound` metres and straight after. */
  const trace = (unwound: number, to: number, lock = 0.4) => {
    const d = Array.from({ length: to + 1 }, (_, i) => i);
    return { d, steering: d.map((x) => (x >= 120 && x < unwound ? lock : 0.01)) };
  };

  it('stops at the exit when the wheel is already straight there', () => {
    expect(profileEnd(corner, trace(300, 340))).toBe(320);
  });

  it('runs on until the wheel has been straight for a few metres in a long corner', () => {
    expect(profileEnd(corner, trace(390, 420))).toBe(400);
  });

  it("waits while the wheel is still turning, and doesn't run on for ever", () => {
    expect(profileEnd(corner, trace(1000, 380))).toBeNull();
    expect(profileEnd(corner, trace(1000, 700))).toBe(320 + PROFILE_TAIL);
  });

  it('never runs into the next corner', () => {
    const close: Corner = { ...corner, ranges: [[100, 360]] };
    expect(profileEnd(close, trace(1000, 700))).toBe(360);
  });
});
