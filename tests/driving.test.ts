/**
 * Gearing, track use, pedal technique, trail braking, lock-ups and slip angle, on laps built to show each thing.
 */
import { describe, expect, it } from 'vitest';
import { slipAngleProfile, summariseSlip, type SlipSummary } from '../src/shared/analysis/slip.ts';
import { describeLockUps, describeSlip, lockUpMoments, slipHeadline, wheelsInWords } from '../src/shared/format.ts';
import type { LiveEvent } from '../src/shared/model/types.ts';
import type { Corner } from '../src/shared/analysis/corners.ts';
import { analyseGearing, heldGears } from '../src/shared/analysis/gearing.ts';
import { cornerPedals, fullThrottleShare } from '../src/shared/analysis/pedals.ts';
import { resampleByDistance } from '../src/shared/analysis/resample.ts';
import { balanceMarks, lockUpMarks, markedStretches, stringTheory } from '../src/shared/analysis/string-theory.ts';
import { analyseTrackUse } from '../src/shared/analysis/track-use.ts';
import { coachingAction, entryChips, exitChips, markLines, rulerArrow, rulerSpecs } from '../src/web/lib/trail-braking.ts';
import { emptyTrace, type LapSummary, type LapTrace } from '../src/shared/model/types.ts';

const RATE = 60;
const summary = (lap: number, overrides: Partial<LapSummary> = {}): LapSummary =>
  ({ lap, kind: 'flying', valid: true, lapTime: 60, ...overrides }) as LapSummary;

type Sample = Partial<Record<keyof LapTrace, number>>;

/** A trace from a function of time: each call returns the channels at that moment; distance follows speed. */
function build(seconds: number, at: (t: number) => Sample): LapTrace {
  const trace = emptyTrace();
  let d = 0;
  for (let i = 0; i < seconds * RATE; i++) {
    const t = i / RATE;
    const s = at(t);
    const speed = s.speed ?? 30;
    for (const key of Object.keys(trace) as (keyof LapTrace)[]) {
      if (key === 't') trace.t.push(t);
      else if (key === 'd') trace.d.push(d);
      else trace[key].push(s[key] ?? (key === 'speed' ? speed : 0));
    }
    d += speed / RATE;
  }
  return trace;
}

const corner = (overrides: Partial<Corner>): Corner => ({
  id: 1,
  name: 'T1',
  apex: 200,
  entry: 100,
  exit: 300,
  ranges: [[100, 300]],
  minSpeed: 20,
  direction: 'left',
  ...overrides,
});

describe('gearing', () => {
  const LIMIT = 8000;
  // Accelerating flat out through the gears: each gear spans 10 m/s, and the next gear pulls less.
  const ratio = (gear: number) => 8000 / (10 + gear * 10);
  const accelerate = (shiftAt: number, pullAfter: number) =>
    build(12, (t) => {
      const speed = 12 + t * 4;
      let gear = Math.max(1, Math.min(5, Math.floor((speed - 10) / 10) + 1));
      // Change up at `shiftAt` of the limit rather than at it.
      if ((speed * ratio(gear)) / LIMIT < shiftAt && gear > 1 && (speed * ratio(gear - 1)) / LIMIT < 1) gear--;
      const sinceShift = (speed - 10) % 10;
      return {
        speed,
        gear,
        rpm: speed * ratio(gear),
        throttle: 1,
        lonG: sinceShift < 3 ? pullAfter : 0.4,
      };
    });

  it('keeps the gear held through the neutral blip of a shift', () => {
    const trace = build(1, (t) => ({ gear: t < 0.4 ? 2 : t < 0.46 ? 0 : 3 }));
    const held = heldGears(trace);
    expect(new Set(held)).toEqual(new Set([2, 3]));
    expect(held.filter((g) => g === 0)).toHaveLength(0);
  });

  it('says change up sooner when the next gear pulls harder', () => {
    const laps = [1, 2, 3].map((lap) => ({ summary: summary(lap), trace: accelerate(0.8, 0.6) }));
    const result = analyseGearing(laps, []);
    expect(result.gears.map((g) => g.gear)).toEqual([1, 2, 3, 4, 5]);
    const upshift = result.upshifts.find((u) => u.from === 2)!;
    expect(upshift.count).toBe(3);
    expect(upshift.pullChange).toBeGreaterThan(0.1);
    expect(upshift.verdict).toBe('earlier');
  });

  it('finds the rev limiter holding a gear', () => {
    const trace = build(4, (t) => ({ speed: 50, gear: 4, rpm: t < 1 ? 7000 : LIMIT, throttle: 1 }));
    const lead = build(4, () => ({ speed: 30, gear: 3, rpm: LIMIT * 0.9, throttle: 1 }));
    const result = analyseGearing([{ summary: summary(1), trace }, { summary: summary(2), trace: lead }], [corner({ entry: 500 })]);
    expect(result.limiterHits).toHaveLength(1);
    expect(result.limiterHits[0]).toMatchObject({ lap: 1, gear: 4, before: 'T1' });
    expect(result.limiterHits[0].seconds).toBeGreaterThan(2.5);
  });

  it('flags downshifts that rev past the limit', () => {
    const trace = build(3, (t) => ({
      speed: 30,
      brake: 1,
      gear: t < 1 ? 4 : 3,
      rpm: t < 1 ? 7000 : t < 1.2 ? LIMIT * 1.05 : 7500,
      throttle: 0,
    }));
    const flat = build(5, () => ({ throttle: 1, rpm: LIMIT, gear: 2 }));
    const result = analyseGearing([{ summary: summary(1), trace }, { summary: summary(2), trace: flat }], []);
    expect(result.downshifts).toEqual([expect.objectContaining({ from: 4, to: 3, count: 1, overRevs: 1 })]);
  });
});

describe('track use', () => {
  // A left-hand arc of radius 100 m. Laps run at an offset from the middle (+ is left, towards the inside).
  const arc = (offset: (d: number) => number, kerb: (d: number) => number = () => 0): LapTrace =>
    build(400 / 30, (t) => {
      const d = t * 30;
      const angle = d / 100;
      const r = 100 - offset(d);
      return { speed: 30, x: r * Math.cos(angle), z: r * Math.sin(angle), latG: 0.9, kerb: kerb(d) };
    });
  const T1 = corner({ entry: 60, apex: 200, exit: 340 });

  it('measures how far from the kerb each lap stayed', () => {
    const reference = arc(() => 0);
    // Lap 2 touches the inside kerb (left wheels) 3 m inside the reference line at the apex.
    const onKerb = arc(
      (d) => (Math.abs(d - 200) < 15 ? 3 : 0),
      (d) => (Math.abs(d - 200) < 5 ? 1 | 4 : 0),
    );
    const laps = [
      { summary: summary(1), trace: reference },
      { summary: summary(2), trace: onKerb },
    ];
    const result = analyseTrackUse(laps, [T1], 1, new Map([[1, 1]]));
    const apex = result.corners[0].apex!;
    expect(apex.side).toBe('left');
    expect(apex.kerbLaps).toBe(1);
    expect(apex.best?.kerb).toBe(false);
    expect(apex.best?.gap).toBeCloseTo(3, 0);
    expect(result.corners[0].turnIn?.side).toBe('right');
  });

  it("can't measure laps saved before kerb contact was recorded", () => {
    const old = arc(() => 0);
    (old as Partial<LapTrace>).kerb = undefined;
    expect(analyseTrackUse([{ summary: summary(1), trace: old }], [T1], 1).lapsAnalysed).toBe(0);
  });
});

describe('pedal technique', () => {
  const T1 = corner({ entry: 0, apex: 200, exit: 400 });
  // Brake from 1 s: full within 0.2 s, held, then eased off from 3 s to 4 s while turning in from 3.2 s.
  // Throttle picked up at 5 s, backed off once, flat out at 6.5 s.
  const lap = resampleByDistance(
    build(12, (t) => ({
      speed: 40,
      brake: t < 1 ? 0 : t < 1.2 ? (t - 1) / 0.2 : t < 3 ? 1 : t < 4 ? 1 - (t - 3) : 0,
      throttle: t > 3 && t < 4 ? 0.8 : 0,
      throttleIn: t < 5 ? 0 : t < 5.5 ? 0.5 : t < 5.8 ? 0.3 : t < 6.5 ? 0.7 : 1,
      steering: t < 3.2 ? 0 : t < 5 ? -0.3 : 0.1,
    })),
  );

  it('times the brake application, release and trail', () => {
    const p = cornerPedals(lap, T1, 0);
    // At 90% of the peak by 1.18 s; below 90% from 3.1 s and off (under 5%) at 3.95 s; turned in at 3.2 s.
    expect(p.brake!.toPeak).toBeCloseTo(0.18, 1);
    expect(p.brake!.release).toBeCloseTo(0.85, 1);
    expect(p.brake!.trail).toBeCloseTo(0.75, 1);
    expect(p.brake!.reapplied).toBe(0);
  });

  it("reads the pedal, not the game's blip, and finds the hesitation", () => {
    const p = cornerPedals(lap, T1, 0);
    expect(p.throttle.pickup).toBeGreaterThan(40 * 5 - 5);
    expect(p.throttle.toFull).toBeCloseTo(1.5, 1);
    expect(p.throttle.hesitations).toBe(1);
    expect(fullThrottleShare(lap)).toBeCloseTo(5.5 / 12, 1);
  });
});

describe('trail braking (string theory)', () => {
  // A corner in 60 points: braking straight, turning in, most lock at point 30, then unwinding.
  const corner = (brakeAt: (i: number) => number, throttleAt: (i: number) => number) => {
    const steering = Array.from({ length: 60 }, (_, i) => (i < 10 ? 0 : i <= 30 ? -0.4 * ((i - 10) / 20) : -0.4 * (1 - (i - 30) / 25)));
    return stringTheory(
      steering.map((s) => Math.min(0, s)),
      steering.map((_, i) => brakeAt(i)),
      steering.map((_, i) => throttleAt(i)),
    )!;
  };

  it('reads the string being followed: brake off at full lock, flat out as the wheel straightens', () => {
    const s = corner(
      (i) => (i < 10 ? 1 : i <= 30 ? 1 - (i - 10) / 20 : 0),
      (i) => (i < 30 ? 0 : Math.min(1, (i - 30) / 25)),
    );
    expect(s.lock).toBeCloseTo(0.4, 1);
    expect(s.entry!.brakeOffAt).toBeGreaterThan(0.9);
    expect(s.entry!.offString).toBeLessThan(0.05);
    expect(s.exit!.flatOutAt).toBeLessThan(0.1);
    expect(s.exit!.offString).toBeLessThan(0.1);
  });

  it('spots the brake coming off before turn-in, and heavy braking with lock', () => {
    const early = corner((i) => (i < 9 ? 1 : 0), () => 0);
    expect(early.entry!.brakeOffAt).toBeLessThan(0.05);
    const late = corner((i) => (i <= 28 ? 1 : 0), () => 0);
    expect(late.entry!.heavyWithLock).toBe(1);
    expect(late.exit!.flatOutAt).toBeNull();
  });

  it("doesn't read a corner taken with hardly any steering", () => {
    expect(stringTheory([0.01, 0.02, 0.01], [1, 0, 0], [0, 1, 1])).toBeNull();
  });

  // Same corner, sampled every 2 m from 100 m into the lap.
  const trailing = corner(
    (i) => (i < 10 ? 1 : i <= 30 ? 1 - (i - 10) / 20 : 0),
    (i) => (i < 30 ? 0 : Math.min(1, (i - 30) / 25)),
  );

  it('marks where a wheel was locked on the way in, by distance along the corner', () => {
    const points = trailing.entry!.points;
    // Locked from 130 m to 136 m: samples 15 to 18.
    const marks = lockUpMarks(points, 100, 2, [{ from: 130, until: 136 }]);
    const locked = points.filter((_, i) => marks[i] === 'lock-up').map((p) => p.index);
    expect(locked).toEqual([15, 16, 17, 18]);
    expect(lockUpMarks(points, 100, 2, []).every((m) => m === null)).toBe(true);
  });

  it('marks understeer and oversteer on the way out, leaving neutral alone', () => {
    const balance = Array.from({ length: 60 }, (_, i) => (i >= 34 && i <= 37 ? -0.3 : i >= 44 && i <= 45 ? 0.25 : 0.05));
    const points = trailing.exit!.points;
    const stretches = markedStretches(balanceMarks(points, balance));
    expect(stretches.map((s) => [s.mark, points[s.first].index, points[s.last].index])).toEqual([
      ['oversteer', 34, 37],
      ['understeer', 44, 45],
    ]);
    expect(balanceMarks(points, []).every((m) => m === null)).toBe(true);
  });

  it('joins stretches a sample or two apart, but never across another mark', () => {
    const marks = ['oversteer', null, 'oversteer', 'understeer', null, null, null, 'understeer'] as const;
    expect(markedStretches([...marks])).toHaveLength(4);
    expect(markedStretches([...marks], 2).map((s) => [s.mark, s.first, s.last])).toEqual([
      ['oversteer', 0, 2],
      ['understeer', 3, 3],
      ['understeer', 7, 7],
    ]);
  });

  // The full card: one thing to try, a chip over each plot, and two rulers against your best run.
  const noMarks = (n: number) => Array.from({ length: n }, () => null);
  const lockUp = { wheels: ['FL' as const], from: 130, until: 136, duration: 0.3, peak: -0.6 };

  it('puts a lock-up first in the one thing to try, and names the wheel on its chip', () => {
    const entry = trailing.entry!.points;
    const exit = trailing.exit!.points;
    const lines = markLines(entry, lockUpMarks(entry, 100, 2, [lockUp]), exit, noMarks(exit.length), [lockUp], 100, 2);
    // Locked at 25–40% lock: too much brake for the lock, not too much brake.
    expect(coachingAction(lines, trailing, null)).toEqual({ text: 'Let the brake off sooner as the lock goes on.', mark: 'lock-up', ruler: null });
    expect(entryChips(lines, true, true)).toEqual([expect.objectContaining({ tone: 'lock-up', text: 'FL locked' })]);
    expect(entryChips([], true, true)).toEqual([{ tone: 'neutral', text: 'No lock-ups' }]);
    // Until lock-ups can be read there's nothing to say either way.
    expect(entryChips([], true, false)).toEqual([]);
  });

  it('says Neutral on the way out only when nothing is marked, even too briefly for a line', () => {
    const exit = trailing.exit!.points;
    const brief = noMarks(exit.length).map((_, i) => (i === 3 ? ('oversteer' as const) : null));
    expect(exitChips([], noMarks(exit.length), true)).toEqual([{ tone: 'neutral', text: 'Neutral' }]);
    expect(exitChips([], brief, true)).toEqual([]);
    expect(exitChips([], noMarks(exit.length), false)[0].tone).toBe('unknown');
    const sliding = noMarks(exit.length).map((_, i) => (i >= 3 && i <= 6 ? ('oversteer' as const) : null));
    const lines = markLines([], [], exit, sliding, [], 100, 2);
    expect(exitChips(lines, sliding, true).map((c) => [c.tone, c.text])).toEqual([['oversteer', 'Oversteer']]);
  });

  it('places the brake coming off and flat out on the rulers, and points only the one the tip is about', () => {
    // Brake off a quarter of the way into the lock, and flat out late: against a run that trailed to full lock.
    const run = corner(
      (i) => (i < 10 ? 1 : i < 15 ? 1 - (i - 10) / 5 : 0),
      (i) => (i < 40 ? 0 : Math.min(1, (i - 40) / 8)),
    );
    const action = coachingAction([], run, trailing)!;
    expect(action).toEqual({ text: 'Keep a little brake on deeper into the turn, as on your best run.', mark: null, ruler: 'brake-off' });
    const [brake, flat] = rulerSpecs(run, trailing, 'Best run');
    expect(brake.you).toBeLessThan(0.3);
    expect(brake.best).toBeGreaterThan(0.9);
    // Flat out runs from the most lock on the left to none on the right, so later is further right.
    expect(flat.you!).toBeLessThan(flat.best!);
    expect(rulerArrow(brake, action.ruler)).toBeGreaterThan(0);
    expect(rulerArrow(flat, action.ruler)).toBe(0);
    expect(rulerArrow(brake, null)).toBe(0);
  });

  it('puts a run that never went flat out at the far end of the flat-out ruler, marked short', () => {
    const neverFlat = corner(
      (i) => (i < 10 ? 1 : i <= 30 ? 1 - (i - 10) / 20 : 0),
      (i) => (i < 30 ? 0 : 0.6),
    );
    const flat = rulerSpecs(neverFlat, null, 'Best run')[1];
    expect([flat.you, flat.youShort, flat.best, flat.value]).toEqual([1, true, null, 'Not by the exit']);
    expect(flat.label).toBe('Flat out: not by the exit.');
  });
});

describe('lock-ups', () => {
  const lock = (wheel: LiveEvent['wheel'], distance: number, until: number, duration = 0.2, peak = -0.4): LiveEvent => ({
    kind: 'lock-up',
    wheel,
    corner: 'T1',
    distance,
    until,
    duration,
    peak,
    lap: 3,
  });

  it('treats wheels locking together as one moment, and separate stops as more', () => {
    const events = [lock('FR', 104, 112), lock('FL', 100, 110, 0.3), { ...lock('RL', 105, 106), kind: 'wheelspin' as const }, lock('FL', 150, 152)];
    const moments = lockUpMoments(events);
    expect(moments).toHaveLength(2);
    expect(moments[0]).toMatchObject({ wheels: ['FL', 'FR'], from: 100, until: 112, duration: 0.3 });
    expect(moments[1].wheels).toEqual(['FL']);
  });

  it('names the wheels the way you would say them', () => {
    expect(wheelsInWords(['FL'])).toBe('front left');
    expect(wheelsInWords(['FL', 'FR'])).toBe('both fronts');
    expect(wheelsInWords(['FR', 'RL'])).toBe('front right and rear left');
    expect(wheelsInWords(['FL', 'FR', 'RR'])).toBe('both fronts and rear right');
    expect(wheelsInWords(['FL', 'FR', 'RL', 'RR'])).toBe('all four wheels');
  });

  it('says which wheel, how long and where, or nothing when the brakes never locked', () => {
    expect(describeLockUps([], 200)).toBeNull();
    expect(describeLockUps(lockUpMoments([lock('FL', 158, 170, 0.34)]), 200)).toEqual({
      title: 'Lock-up',
      detail: 'front left, 0.3 s, 40 m before the apex',
    });
    expect(describeLockUps(lockUpMoments([lock('RR', 198, 202, 0.06, -1)]), 200)).toEqual({
      title: 'Lock-up',
      detail: 'rear right, fully locked, under 0.1 s, at the apex',
    });
    expect(describeLockUps(lockUpMoments([lock('FL', 120, 130), lock('FR', 180, 185, 0.5)]), 200)).toEqual({
      title: '2 lock-ups',
      detail: 'both fronts, longest 0.5 s, first 80 m before the apex',
    });
  });
});

describe('slip angle', () => {
  const RADIANS = Math.PI / 180;
  /** 30 m/s, pointing `angle(d)` degrees away from where the car is going. Forwards is negative, as the game sends it. */
  const sliding = (speed: number, angle: (d: number) => number) =>
    build(4, (t) => {
      const degrees = angle(speed * t);
      return { speed, vLat: speed * Math.sin(degrees * RADIANS), vLon: -speed * Math.cos(degrees * RADIANS) };
    });
  // 2° all the way, with a snap to 9° for a few samples around 60 m.
  const snap = sliding(30, (d) => (d > 58 && d < 62 ? 9 : 2));

  it('keeps the most the car slipped within each stretch, so a short snap still shows', () => {
    const profile = slipAngleProfile(snap, false, 0, 100, 2);
    expect(profile).toHaveLength(51);
    expect(profile[30]).toBeCloseTo(9, 3);
    expect(profile[10]).toBeCloseTo(2, 3);
    expect(profile.every((v) => v !== null)).toBe(true);
  });

  it('has nothing to say at a crawl, or for a lap saved without the car’s own velocity', () => {
    expect(slipAngleProfile(sliding(5, () => 30), false, 0, 20, 2).every((v) => v === null)).toBe(true);
    const old = { ...snap, vLat: [], vLon: [] };
    expect(slipAngleProfile(old, false, 0, 100, 2).every((v) => v === null)).toBe(true);
  });

  it('finds the peak, the part of the corner it came in, and how far was spent past the usual limit', () => {
    const profile = slipAngleProfile(snap, false, 0, 100, 2);
    const summary = summariseSlip(profile, 0, 2, 80, 4)!;
    expect(summary.peak).toBeCloseTo(9, 3);
    expect(summary.peakAt).toBeGreaterThanOrEqual(58);
    expect(summary.peakAt).toBeLessThanOrEqual(62);
    expect(summary.phase).toBe('entry');
    expect(summary.beyond).toBeGreaterThanOrEqual(4);
    expect(summary.beyond).toBeLessThanOrEqual(8);
    expect(summariseSlip(profile, 0, 2, 60, null)).toMatchObject({ phase: 'mid', beyond: 0 });
    expect(summariseSlip(profile, 0, 2, 20, null)!.phase).toBe('exit');
    expect(summariseSlip([null, null], 0, 2, 0, 4)).toBeNull();
  });

  it('says a slide is a slide, and otherwise sets the peak against your best run', () => {
    const at = (peak: number, phase: SlipSummary['phase']): SlipSummary => ({ peak, peakAt: 0, phase, beyond: 0 });
    expect(describeSlip(at(9, 'exit'), at(5, 'mid'), 4.5)).toBe("Slid to 9.0° on the exit, 4.5° past the car's usual limit.");
    expect(describeSlip(at(6.2, 'mid'), at(5, 'mid'), 4.6)).toBe('Most sideways mid-corner, at 6.2°: 1.2° more than on your best run.');
    expect(describeSlip(at(3.8, 'mid'), at(5, 'mid'), 4.6)).toBe('Most sideways mid-corner, at 3.8°: 1.2° less than on your best run.');
    expect(describeSlip(at(5.2, 'entry'), at(5, 'mid'), 4.6)).toBe('Most sideways on the way in, at 5.2°: much as on your best run.');
    expect(describeSlip(at(5.2, 'mid'), null, null)).toBe('Most sideways mid-corner, at 5.2°.');
  });

  it('says the same in a few words for the full card, and nothing when there is nothing to add', () => {
    const at = (peak: number, phase: SlipSummary['phase']): SlipSummary => ({ peak, peakAt: 0, phase, beyond: 0 });
    expect(slipHeadline(at(9, 'exit'), at(5, 'mid'), 4.5)).toBe('Slid 4.5° past the limit on the exit.');
    expect(slipHeadline(at(6.2, 'mid'), at(5, 'mid'), 4.6)).toBe('1.2° more sideways than your best run.');
    expect(slipHeadline(at(3.8, 'mid'), at(5, 'mid'), 4.6)).toBe('1.2° less sideways than your best run.');
    expect(slipHeadline(at(5.2, 'entry'), at(5, 'mid'), 4.6)).toBe('As sideways as your best run.');
    // The chart and the ruler already show the peak: without a slide or a best run, there's no headline.
    expect(slipHeadline(at(5.2, 'mid'), null, 4.6)).toBeNull();
  });
});
