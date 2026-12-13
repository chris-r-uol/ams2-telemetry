/**
 * What the Trail braking card says about the corner you just drove, kept apart from the card
 * so it can be tested: the marked stretches in words, the one thing to try, the chips over
 * each plot and the two rulers beside them.
 */
import type { Wheel } from '../../shared/analysis/chassis.ts';
import { markedStretches, type StringMark, type StringPoint, type StringTheory } from '../../shared/analysis/string-theory.ts';
import { wheelsInWords, type LockUpMoment } from '../../shared/format.ts';

const pct = (share: number | null | undefined) => (share === null || share === undefined ? '–' : `${Math.round(share * 100)}%`);
const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const WHEEL_ORDER: Wheel[] = ['FL', 'FR', 'RL', 'RR'];

export interface Facts {
  brakeOff: string;
  heavy: string;
  flatOut: string;
  atLock: string;
}

export function facts(s: StringTheory | null): Facts {
  return {
    brakeOff: !s?.entry ? 'No braking' : s.entry.brakeOffAt < 0.05 ? 'Before turning in' : `At ${pct(s.entry.brakeOffAt)} lock`,
    heavy: s?.entry ? pct(s.entry.heavyWithLock) : '–',
    flatOut: !s?.exit ? '–' : s.exit.flatOutAt === null ? 'Not by the exit' : `With ${pct(s.exit.flatOutAt)} lock on`,
    atLock: s?.exit ? pct(s.exit.throttleAtLock) : '–',
  };
}

/** One marked stretch of this run, in words. */
export interface MarkLine {
  mark: StringMark;
  /** For the full card and screen readers. */
  text: string;
  /** For the glance card. */
  short: string;
  /** What to try, for the full card. */
  action: string;
  /** The wheels that locked, for a lock-up. */
  wheels: Wheel[];
}

/** "at 30% lock", or "at 20–45% lock" in the order the wheel moved. */
function lockRange(points: StringPoint[]): string {
  const a = Math.round(points[0].steer * 100);
  const b = Math.round(points[points.length - 1].steer * 100);
  return Math.abs(a - b) < 5 ? `at ${a}% lock` : `at ${a}–${b}% lock`;
}

/** The wheels that locked between two distances. */
export function wheelsBetween(lockUps: LockUpMoment[], from: number, to: number, step: number): Wheel[] {
  const wheels = new Set<Wheel>();
  for (const l of lockUps) if (l.from <= to + step / 2 && l.until >= from - step / 2) l.wheels.forEach((w) => wheels.add(w));
  return WHEEL_ORDER.filter((w) => wheels.has(w));
}

/**
 * What the marks say. Same-colour stretches a couple of samples apart are one line, and a
 * balance stretch has to last more than one sample to be worth a line (the trace still shows it).
 */
export function markLines(
  entry: StringPoint[],
  entryMarks: (StringMark | null)[],
  exit: StringPoint[],
  exitMarks: (StringMark | null)[],
  lockUps: LockUpMoment[],
  from: number,
  step: number,
): MarkLine[] {
  const lines: MarkLine[] = [];
  for (const s of markedStretches(entryMarks, 2)) {
    const points = entry.slice(s.first, s.last + 1);
    const at = (p: StringPoint) => from + p.index * step;
    const wheels = wheelsBetween(lockUps, at(points[0]), at(points[points.length - 1]), step);
    const who = capitalise(wheels.length ? wheelsInWords(wheels) : 'a wheel');
    const brake = pct(Math.max(...points.map((p) => p.pedal)));
    const most = Math.max(...points.map((p) => p.steer));
    lines.push({
      mark: 'lock-up',
      text: `${who} locked ${lockRange(points)}, on ${brake} brake`,
      short: `${who} locked ${lockRange(points)}`,
      // Locking before the wheel turns is too much brake; locking with lock on is too much brake for the lock.
      action: most < 0.15 ? 'Press a little less hard at the top of the braking zone.' : 'Let the brake off sooner as the lock goes on.',
      wheels,
    });
  }
  for (const s of markedStretches(exitMarks, 2)) {
    if (s.last === s.first) continue;
    const points = exit.slice(s.first, s.last + 1);
    const throttle = pct(Math.max(...points.map((p) => p.pedal)));
    const word = s.mark === 'oversteer' ? 'Oversteer' : 'Understeer';
    lines.push({
      mark: s.mark,
      text: `${word} on the throttle ${lockRange(points)}, on ${throttle} throttle`,
      short: `${word} on the throttle ${lockRange(points)}`,
      action: s.mark === 'oversteer' ? 'Let the throttle down more slowly as you unwind.' : 'Unwind a little more before adding throttle.',
      wheels: [],
    });
  }
  return lines;
}

export type RulerId = 'brake-off' | 'flat-out';

/** The one thing to try, and what it's about: a lock-up, a slide, or a difference from your best run. */
export interface Action {
  text: string;
  mark: StringMark | null;
  /** The ruler it moves, which then points from this run towards your best. */
  ruler: RulerId | null;
}

/**
 * What to try for the difference from your best run most worth knowing about, or a general
 * pointer without one. The rulers and the table show the numbers behind it.
 */
function standout(run: StringTheory, best: StringTheory | null): Action | null {
  const inRun = run.entry;
  const inBest = best?.entry ?? null;
  const outRun = run.exit;
  const outBest = best?.exit ?? null;
  const action = (text: string, ruler: RulerId | null = null): Action => ({ text, mark: null, ruler });
  if (inRun && inRun.heavyWithLock >= 0.5 && (!inBest || inRun.heavyWithLock - inBest.heavyWithLock >= 0.25)) {
    return action('Ease off the brake as the lock goes on: heavy brake with half the lock on is too much for the front.');
  }
  if (inRun && inBest && inBest.brakeOffAt - inRun.brakeOffAt >= 0.2) {
    return action('Keep a little brake on deeper into the turn, as on your best run.', 'brake-off');
  }
  if (inRun && !inBest && inRun.brakeOffAt < 0.05) {
    return action('Trail a little brake into the turn to help the front bite.');
  }
  if (outRun && outBest && outRun.flatOutAt === null && outBest.flatOutAt !== null) {
    return action('Get to full throttle before the exit, as on your best run.', 'flat-out');
  }
  if (outRun && outBest && outRun.throttleAtLock - outBest.throttleAtLock >= 0.3) {
    return action('Feed the throttle in as you unwind, not before.');
  }
  if (outRun && outBest && outRun.flatOutAt !== null && outBest.flatOutAt !== null && outBest.flatOutAt - outRun.flatOutAt >= 0.25) {
    return action('Go flat out sooner as you unwind, as on your best run.', 'flat-out');
  }
  return null;
}

/** A lock-up or a slide comes first: it's the tyres saying the pedal asked too much. Understeer comes after the rest. */
export function coachingAction(lines: MarkLine[], run: StringTheory, best: StringTheory | null): Action | null {
  const first = (mark: StringMark): Action | null => {
    const line = lines.find((l) => l.mark === mark);
    return line ? { text: line.action, mark, ruler: null } : null;
  };
  return first('lock-up') ?? first('oversteer') ?? standout(run, best) ?? first('understeer');
}

/** A word or two over a plot, in the mark's colour: what happened in that half of the corner. */
export interface Chip {
  tone: StringMark | 'neutral' | 'unknown';
  text: string;
  /** The longer story, for a tooltip. */
  title?: string;
}

export function entryChips(lines: MarkLine[], hasEntry: boolean, lockChecks: boolean): Chip[] {
  const locks = lines.filter((l) => l.mark === 'lock-up');
  if (locks.length) {
    const wheels = WHEEL_ORDER.filter((w) => locks.some((l) => l.wheels.includes(w)));
    return [{ tone: 'lock-up', text: `${wheels.length ? wheels.join('+') : 'Wheel'} locked`, title: locks.map((l) => l.text).join('. ') }];
  }
  return hasEntry && lockChecks ? [{ tone: 'neutral', text: 'No lock-ups' }] : [];
}

/** "Neutral" only when nothing on the way out is marked, not even a moment too brief for a line. */
export function exitChips(lines: MarkLine[], exitMarks: (StringMark | null)[], hasBalance: boolean): Chip[] {
  const slides = lines.filter((l) => l.mark !== 'lock-up');
  if (slides.length) {
    const marks = [...new Set(slides.map((l) => l.mark))];
    return marks.map((mark) => ({
      tone: mark,
      text: mark === 'oversteer' ? 'Oversteer' : 'Understeer',
      title: slides.filter((l) => l.mark === mark).map((l) => l.text).join('. '),
    }));
  }
  if (exitMarks.length === 0 || exitMarks.some((m) => m !== null)) return [];
  return hasBalance
    ? [{ tone: 'neutral', text: 'Neutral' }]
    : [{ tone: 'unknown', text: 'Balance soon', title: 'Understeer and oversteer on the throttle show once steering has been calibrated' }];
}

/** One ruler: where along the lock something happened, this run against your best run. */
export interface RulerSpec {
  id: RulerId;
  name: string;
  /** This run, in words. */
  value: string;
  /** Positions along the ruler, 0..1 left to right; null for no marker. */
  you: number | null;
  best: number | null;
  /** This run's marker stands for "not by the end of the ruler". */
  youShort: boolean;
  bestShort: boolean;
  ends: [string, string];
  /** The whole ruler in words, for screen readers. */
  label: string;
}

/**
 * Where the brake came off and where you went flat out, on the same lock scale as the plots above:
 * in, from no lock to the most; out, from the most lock back to none. Left is always earlier in the corner.
 */
export function rulerSpecs(run: StringTheory, best: StringTheory | null, bestLabel: string): RulerSpec[] {
  const you = facts(run);
  const them = facts(best);
  const flatOut = (s: StringTheory | null) => (s?.exit ? (s.exit.flatOutAt === null ? 1 : 1 - s.exit.flatOutAt) : null);
  const words = (name: string, mine: string, theirs: string) =>
    `${name}: ${mine.toLowerCase()}${best ? `; ${bestLabel.toLowerCase()} ${theirs.toLowerCase()}` : ''}.`;
  return [
    {
      id: 'brake-off',
      name: 'Brake off',
      value: you.brakeOff,
      you: run.entry ? run.entry.brakeOffAt : null,
      best: best?.entry ? best.entry.brakeOffAt : null,
      youShort: false,
      bestShort: false,
      ends: ['No lock', 'Most lock'],
      label: words('Brake fully off', you.brakeOff, them.brakeOff),
    },
    {
      id: 'flat-out',
      name: 'Flat out',
      value: you.flatOut,
      you: flatOut(run),
      best: flatOut(best),
      youShort: run.exit?.flatOutAt === null,
      bestShort: best?.exit?.flatOutAt === null,
      ends: ['Most lock', 'No lock'],
      label: words('Flat out', you.flatOut, them.flatOut),
    },
  ];
}

/** Markers closer than this don't get an arrow: there's no room for one. */
const RULER_GAP = 0.08;

/**
 * The arrow on a ruler, from this run towards your best: only on the ruler the action is about,
 * so the arrow and the words always agree. + to the right, − to the left, 0 for none.
 */
export function rulerArrow(ruler: RulerSpec, pointed: RulerId | null): number {
  if (ruler.id !== pointed || ruler.you === null || ruler.best === null) return 0;
  const gap = ruler.best - ruler.you;
  return Math.abs(gap) >= RULER_GAP ? gap : 0;
}
