import type { Wheel } from './analysis/chassis.ts';
import type { CoachTip, TipKind } from './analysis/coach.ts';
import { SLIP, type SlipPhase, type SlipSummary } from './analysis/slip.ts';
import type { GameId, LiveEvent } from './model/types.ts';
import type { SessionState } from './protocol/constants.ts';

export type SpeedUnit = 'kmh' | 'mph';
export type TemperatureUnit = 'c' | 'f';
export type PressureUnit = 'psi' | 'kpa' | 'bar';

export interface Units {
  speed: SpeedUnit;
  temperature: TemperatureUnit;
  pressure: PressureUnit;
}

export const DEFAULT_UNITS: Units = { speed: 'kmh', temperature: 'c', pressure: 'psi' };

export const speedIn = (ms: number, unit: SpeedUnit) => (unit === 'mph' ? ms * 2.2369363 : ms * 3.6);
export const speedLabel = (unit: SpeedUnit) => (unit === 'mph' ? 'mph' : 'km/h');
export const temperatureIn = (c: number, unit: TemperatureUnit) => (unit === 'f' ? c * 1.8 + 32 : c);
export const temperatureLabel = (unit: TemperatureUnit) => (unit === 'f' ? '°F' : '°C');
export const pressureIn = (kpa: number, unit: PressureUnit) =>
  unit === 'psi' ? kpa * 0.1450377 : unit === 'bar' ? kpa / 100 : kpa;
export const pressureLabel = (unit: PressureUnit) => (unit === 'psi' ? 'psi' : unit === 'bar' ? 'bar' : 'kPa');

export function formatSpeed(ms: number, unit: SpeedUnit): string {
  return `${Math.round(speedIn(ms, unit))} ${speedLabel(unit)}`;
}

const MINUS = '−';

/** 1:42.315 */
export function formatLapTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '-:--.---';
  const totalMs = Math.round(seconds * 1000);
  const minutes = Math.floor(totalMs / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${minutes}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/** 32.451, or 1:02.345 when over a minute. */
export function formatSectorTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '--.---';
  return seconds >= 60 ? formatLapTime(seconds) : seconds.toFixed(3);
}

/** +0.234 / −0.180, using a true minus sign so the width doesn't jump. */
export function formatDelta(seconds: number | null | undefined, digits = 3): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const rounded = Number(seconds.toFixed(digits));
  const sign = rounded > 0 ? '+' : rounded < 0 ? MINUS : '±';
  return `${sign}${Math.abs(rounded).toFixed(digits)}`;
}

/** Words for screen readers and for anyone who doesn't want to decode a sign. */
export function describeDelta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'no reference yet';
  if (Math.abs(seconds) < 0.0005) return 'level with reference';
  return `${Math.abs(seconds).toFixed(2)} seconds ${seconds > 0 ? 'slower' : 'faster'}`;
}

export const GAME_NAMES: Record<GameId, { short: string; full: string }> = {
  ams2: { short: 'AMS2', full: 'Automobilista 2' },
  acc: { short: 'ACC', full: 'Assetto Corsa Competizione' },
};

/** The game a saved session was driven in: sessions from before ACC support are AMS2. */
export const sessionGame = (session: { game?: GameId }): GameId => session.game ?? 'ams2';

export const SESSION_LABELS: Record<SessionState, string> = {
  invalid: 'No session',
  practice: 'Practice',
  test: 'Test',
  qualify: 'Qualifying',
  formationLap: 'Formation lap',
  race: 'Race',
  timeAttack: 'Time trial',
};

export interface TipText {
  title: string;
  detail: string;
}

/** Human wording for a coaching tip. */
export function describeTip(tip: CoachTip, units: Units): TipText {
  const c = tip.corner;
  const metres = `${Math.round(tip.amount)} m`;
  const speed = `${Math.max(1, Math.round(speedIn(tip.amount, units.speed)))} ${speedLabel(units.speed)}`;
  const ref = tip.referenceLap ? `lap ${tip.referenceLap}` : 'your reference';
  switch (tip.kind) {
    case 'brake-later':
      return {
        title: `Brake later into ${c}`,
        detail: `You started braking ${metres} earlier than ${ref} without carrying any extra speed through the corner.`,
      };
    case 'brake-earlier':
      return {
        title: `Brake a touch earlier into ${c}`,
        detail: `You braked ${metres} later than ${ref}, but the car was slower at the apex. Braking a little earlier protects the exit.`,
      };
    case 'carry-speed':
      return {
        title: `Carry more speed through ${c}`,
        detail: `Minimum speed was ${speed} lower than ${ref}. Release the brake sooner and let the car roll into the apex.`,
      };
    case 'over-driving':
      return {
        title: `Don't over-drive ${c}`,
        detail: `You were quicker at the apex, but ${speed} slower on the exit. Slow in, fast out.`,
      };
    case 'throttle-earlier':
      return {
        title: `Get back on the throttle sooner out of ${c}`,
        detail: `Throttle pickup came ${metres} later than ${ref}.`,
      };
    case 'exit-speed':
      return {
        title: `Improve your exit from ${c}`,
        detail: `Exit speed was ${speed} lower than ${ref}. Open the steering before going to full throttle.`,
      };
    case 'coasting':
      return {
        title: `Stop coasting in ${c}`,
        detail: `${metres} with neither pedal applied. Blend the brake release straight into throttle.`,
      };
    case 'track-limits':
      return {
        title: `Stay on the track at ${c}`,
        detail: `Two or more wheels left the racing surface here.`,
      };
    case 'general':
      return {
        title: `Find time in ${c}`,
        detail: `No single cause stood out. Compare the speed and pedal traces for this corner.`,
      };
  }
}

const SHORT_ACTIONS: Record<TipKind, string> = {
  'brake-later': 'Brake later',
  'brake-earlier': 'Brake a touch earlier',
  'carry-speed': 'Carry more speed',
  'over-driving': 'Slow in, fast out',
  'throttle-earlier': 'Throttle sooner',
  'exit-speed': 'Better exit',
  coasting: "Don't coast",
  'track-limits': 'Stay on the track',
  general: 'Find time here',
};

/** Two or three words, for reading at a glance while driving. */
export function shortAction(kind: TipKind): string {
  return SHORT_ACTIONS[kind];
}

const WHEEL_ORDER: Wheel[] = ['FL', 'FR', 'RL', 'RR'];

/** Lock-ups this close together, such as both fronts at once, read as one moment, metres. */
const LOCK_UP_GAP = 5;
/** A lock-up this deep means the wheel stopped turning. */
const FULLY_LOCKED = -0.9;

/** One moment the brakes locked: one or more wheels, over one stretch of track. */
export interface LockUpMoment {
  /** In FL, FR, RL, RR order. */
  wheels: Wheel[];
  from: number;
  until: number;
  /** Longest single lock-up in it, seconds. */
  duration: number;
  /** Deepest slip: −1 is a wheel that stopped turning. */
  peak: number;
}

/** The lock-ups among these events, grouped into moments along the track. */
export function lockUpMoments(events: readonly LiveEvent[]): LockUpMoment[] {
  const moments: LockUpMoment[] = [];
  const lockUps = events.filter((e) => e.kind === 'lock-up').sort((a, b) => a.distance - b.distance);
  for (const e of lockUps) {
    const last = moments.at(-1);
    if (last && e.distance <= last.until + LOCK_UP_GAP) {
      last.until = Math.max(last.until, e.until);
      last.duration = Math.max(last.duration, e.duration);
      last.peak = Math.min(last.peak, e.peak);
      if (e.wheel && !last.wheels.includes(e.wheel)) last.wheels.push(e.wheel);
    } else {
      moments.push({
        wheels: e.wheel ? [e.wheel] : [],
        from: e.distance,
        until: Math.max(e.distance, e.until),
        duration: e.duration,
        peak: e.peak,
      });
    }
  }
  for (const m of moments) m.wheels.sort((a, b) => WHEEL_ORDER.indexOf(a) - WHEEL_ORDER.indexOf(b));
  return moments;
}

function listWords(words: string[]): string {
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** "front left", "both fronts", "front left and rear right", "all four wheels". */
export function wheelsInWords(wheels: readonly Wheel[]): string {
  const has = (w: Wheel) => wheels.includes(w);
  if (WHEEL_ORDER.every(has)) return 'all four wheels';
  const words: string[] = [];
  for (const [left, right, both, leftWord, rightWord] of [
    ['FL', 'FR', 'both fronts', 'front left', 'front right'],
    ['RL', 'RR', 'both rears', 'rear left', 'rear right'],
  ] as const) {
    if (has(left) && has(right)) words.push(both);
    else if (has(left)) words.push(leftWord);
    else if (has(right)) words.push(rightWord);
  }
  return words.length ? listWords(words) : 'a wheel';
}

/** "40 m before the apex", rounded to 10 m so it reads at a glance. */
export function whereInCorner(distance: number, apex: number): string {
  const before = Math.round((apex - distance) / 10) * 10;
  if (before === 0) return 'at the apex';
  return before > 0 ? `${before} m before the apex` : `${-before} m after the apex`;
}

/** "Lock-up: front left, 0.3 s, 40 m before the apex". Null when nothing locked. */
export function describeLockUps(moments: readonly LockUpMoment[], apex: number): TipText | null {
  if (moments.length === 0) return null;
  const wheels = wheelsInWords([...new Set(moments.flatMap((m) => m.wheels))]);
  const longest = Math.max(...moments.map((m) => m.duration));
  const time = longest < 0.1 ? 'under 0.1 s' : `${longest.toFixed(1)} s`;
  const stopped = moments.some((m) => m.peak <= FULLY_LOCKED) ? 'fully locked' : null;
  const where = whereInCorner(moments[0].from, apex);
  const parts =
    moments.length === 1 ? [wheels, stopped, time, where] : [wheels, stopped, `longest ${time}`, `first ${where}`];
  return {
    title: moments.length === 1 ? 'Lock-up' : `${moments.length} lock-ups`,
    detail: parts.filter((p): p is string => p !== null).join(', '),
  };
}

const SLIP_PHASE_WORDS: Record<SlipPhase, string> = {
  entry: 'on the way in',
  mid: 'mid-corner',
  exit: 'on the exit',
};

/** Where in the corner the car was most sideways: "on the way in", "mid-corner", "on the exit". */
export const slipPhaseWords = (phase: SlipPhase) => SLIP_PHASE_WORDS[phase];

/**
 * The one thing to say about slip angle through a corner: a slide if there was one,
 * otherwise how the peak compares with your best run. `limit` is how sideways the car
 * usually gets at the limit.
 */
export function describeSlip(run: SlipSummary, best: SlipSummary | null, limit: number | null): string {
  const where = SLIP_PHASE_WORDS[run.phase];
  const peak = `${run.peak.toFixed(1)}°`;
  if (limit !== null && run.peak >= limit * SLIP.slide) {
    return `Slid to ${peak} ${where}, ${(run.peak - limit).toFixed(1)}° past the car's usual limit.`;
  }
  if (!best) return `Most sideways ${where}, at ${peak}.`;
  const more = run.peak - best.peak;
  if (Math.abs(more) < SLIP.same) return `Most sideways ${where}, at ${peak}: much as on your best run.`;
  return `Most sideways ${where}, at ${peak}: ${Math.abs(more).toFixed(1)}° ${more > 0 ? 'more' : 'less'} than on your best run.`;
}

/**
 * The same in a few words, for the full card, whose chart and rulers show the rest: a slide,
 * or how much more or less sideways than your best run. Nothing to add without either.
 */
export function slipHeadline(run: SlipSummary, best: SlipSummary | null, limit: number | null): string | null {
  if (limit !== null && run.peak >= limit * SLIP.slide) {
    return `Slid ${(run.peak - limit).toFixed(1)}° past the limit ${SLIP_PHASE_WORDS[run.phase]}.`;
  }
  if (!best) return null;
  const more = run.peak - best.peak;
  if (Math.abs(more) < SLIP.same) return 'As sideways as your best run.';
  return `${Math.abs(more).toFixed(1)}° ${more > 0 ? 'more' : 'less'} sideways than your best run.`;
}

/** +18% / −7%, with a true minus sign. */
export function signedPercent(share: number): string {
  const value = Math.round(share * 100);
  return `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value)}%`;
}

export interface HabitLike {
  kind: CoachTip['kind'];
  corner: string;
  count: number;
  outOf: number;
  averageAmount: number;
  averageTimeLost: number;
}

/** Wording for a pattern that repeats across laps. */
export function describeHabit(h: HabitLike, units: Units): TipText {
  const c = h.corner;
  const metres = `${Math.round(h.averageAmount)} m`;
  const speed = `${Math.max(1, Math.round(speedIn(h.averageAmount, units.speed)))} ${speedLabel(units.speed)}`;
  const often = `${h.count} of ${h.outOf} laps`;
  const cost = h.averageTimeLost >= 0.01 ? `, costing about ${h.averageTimeLost.toFixed(2)} s each time` : '';
  switch (h.kind) {
    case 'brake-later':
      return { title: `You brake early into ${c}`, detail: `On ${often} you braked about ${metres} earlier than your best run${cost}.` };
    case 'brake-earlier':
      return { title: `You overshoot the braking point at ${c}`, detail: `On ${often} you braked about ${metres} later and lost the apex${cost}.` };
    case 'carry-speed':
      return { title: `You're slow through the apex of ${c}`, detail: `On ${often} minimum speed was about ${speed} lower than your best${cost}.` };
    case 'over-driving':
      return { title: `You over-drive the entry to ${c}`, detail: `On ${often} a faster entry cost about ${speed} on the exit${cost}.` };
    case 'throttle-earlier':
      return { title: `You're late on the throttle out of ${c}`, detail: `On ${often} throttle pickup came about ${metres} later than your best${cost}.` };
    case 'exit-speed':
      return { title: `Your exits from ${c} are slow`, detail: `On ${often} exit speed was about ${speed} lower than your best${cost}.` };
    case 'coasting':
      return { title: `You coast into ${c}`, detail: `On ${often} you spent about ${metres} with neither pedal applied${cost}.` };
    case 'track-limits':
      return { title: `You run wide at ${c}`, detail: `Wheels left the racing surface here on ${often}.` };
    case 'general':
      return { title: `You lose time at ${c}`, detail: `It happened on ${often}${cost}.` };
  }
}
