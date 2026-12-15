/**
 * Slices the tick stream into laps.
 *
 * Lap boundaries come from the game's lap counter. The official lap time comes
 * from the time-stats packet when it arrives in time, otherwise it is
 * estimated from the lap clock to within one tick.
 */
import type { FlagColour } from '../../shared/protocol/constants.ts';
import { emptyTrace, type LapContext, type LapKind, type LapSummary, type LapTrace, type Quad } from '../../shared/model/types.ts';
import type { Tick } from './hub.ts';

export interface CompletedLap {
  summary: LapSummary;
  trace: LapTrace;
}

interface LapInProgress {
  lap: number;
  startedAt: number;
  trace: LapTrace;
  startedAtLine: boolean;
  startedInPit: boolean;
  enteredPit: boolean;
  invalid: boolean;
  lastT: number;
  lastD: number;
  sector: number | null;
  splits: number[];
  topSpeed: number;
  tyreTempSum: Quad;
  tyrePressureSum: Quad;
  tyreSamples: number;
  tyreWear: Quad;
  fuelStart: number | null;
  fuelEnd: number | null;
  offTrackCount: number;
  wasOff: boolean;
  pit: PitAccount;
  /** The running order and fuel as of the lap's latest tick. */
  position: number;
  gapAhead: number | null;
  gapBehind: number | null;
  conditions: Conditions | null;
}

/** What happened in the pit lane during one lap. */
interface PitAccount {
  lane: number;
  stationary: number;
  fuelAdded: number;
  /** Wheels whose tyre was swapped: its temperature or wear jumped from one tick to the next. */
  changed: Set<number>;
  flags: FlagColour[];
  /** The last tick's fuel, tyre temperatures and wear, to spot what changed in the box. */
  fuel: number | null;
  temps: Quad | null;
  wear: Quad | null;
}

/** The weather and the size of the field, which come with the session rather than each tick. */
export interface Conditions {
  airC: number;
  trackC: number;
  rain: number;
  cars: number;
}

function pushSample(tr: LapTrace, t: number, d: number, tick: Tick): void {
  tr.t.push(t);
  tr.d.push(d);
  tr.speed.push(tick.speed);
  tr.throttle.push(tick.throttle);
  tr.brake.push(tick.brake);
  tr.steering.push(tick.steering);
  tr.gear.push(tick.gear);
  tr.rpm.push(tick.rpm);
  tr.x.push(tick.x);
  tr.z.push(tick.z);
  tr.latG.push(tick.latG);
  tr.lonG.push(tick.lonG);
  tr.off.push(tick.offWheels);
  tr.steerIn.push(tick.steeringInput);
  tr.throttleIn.push(tick.throttleInput);
  tr.yawRate.push(tick.yawRate);
  tr.vLat.push(tick.vLat);
  tr.vLon.push(tick.vLon);
  tr.vertG.push(tick.vertG);
  tr.pitch.push(tick.pitch);
  tr.roll.push(tick.roll);
  tr.travelFL.push(tick.suspensionTravel[0]);
  tr.travelFR.push(tick.suspensionTravel[1]);
  tr.travelRL.push(tick.suspensionTravel[2]);
  tr.travelRR.push(tick.suspensionTravel[3]);
  tr.damperFL.push(tick.damperVelocity[0]);
  tr.damperFR.push(tick.damperVelocity[1]);
  tr.damperRL.push(tick.damperVelocity[2]);
  tr.damperRR.push(tick.damperVelocity[3]);
  tr.rideFL.push(tick.rideHeight[0]);
  tr.rideFR.push(tick.rideHeight[1]);
  tr.rideRL.push(tick.rideHeight[2]);
  tr.rideRR.push(tick.rideHeight[3]);
  tr.wheelFL.push(tick.wheelRps[0]);
  tr.wheelFR.push(tick.wheelRps[1]);
  tr.wheelRL.push(tick.wheelRps[2]);
  tr.wheelRR.push(tick.wheelRps[3]);
  tr.grounded.push(tick.groundedMask);
  tr.kerb.push(tick.kerbMask);
}

const LEAVING_PITS = new Set(['inPit', 'drivingOutOfPits', 'inGarage', 'drivingOutOfGarage']);
// Returning to the garage mid-lap ends the lap in the pits too.
const ENTERING_PITS = new Set(['drivingIntoPits', 'inPit', 'inGarage']);
// A stop starts by coming into the pit lane from the circuit. Driving out of the pits after
// the garage, or at the start of a session, isn't one.
const PIT_ENTRY = new Set(['drivingIntoPits', 'inPit']);
const GARAGE = new Set(['inGarage', 'drivingOutOfGarage']);
/** Slower than this in the pit lane is stood still for the stop, m/s. */
const STATIONARY = 0.5;
/** A tyre's temperature jumping this far in one tick means it was swapped, °C. Tyres never cool this fast. */
const TYRE_SWAP_JUMP = 4;
/** Wear dropping this much in one tick means a new tyre (wear is sent in steps of about 0.004). */
const TYRE_SWAP_WEAR = 0.002;
const OFFICIAL_TIME_TOLERANCE = 0.75;
/** A lap put in the garage this soon after it began is starting there, not ending there, s. */
const GARAGE_RETURN = 5;

export class LapBuilder {
  trackLength = 0;
  /** Set by whoever feeds the ticks, from the session's context. */
  conditions: Conditions | null = null;

  /** Driven on the circuit since the last reset or visit to the garage, so coming into the pit lane is a stop. */
  private beenOnTrack = false;
  /** In the pit lane for a stop, from coming in until back out on the circuit. Can span the line. */
  private inStop = false;
  private current: LapInProgress | null = null;
  private pending: { lap: LapInProgress; estimate: number; official: number | null } | null = null;
  private recentOfficial: number | null = null;
  private tickInterval = 1 / 60;

  get lap(): number | null {
    return this.current?.lap ?? null;
  }

  /** Smoothed distance into the current lap, metres. */
  get distance(): number {
    const d = this.current?.lastD ?? 0;
    return Number.isFinite(d) ? Math.max(0, d) : 0;
  }

  /** True when the current lap started at the line from the circuit (so a delta makes sense). */
  get isTimedLap(): boolean {
    return !!this.current && this.current.startedAtLine && !this.current.startedInPit;
  }

  get sectorNumber(): number {
    return Math.min(3, (this.current?.splits.length ?? 0) + 1);
  }

  get currentInvalid(): boolean {
    return this.current?.invalid ?? false;
  }

  /** The lap being driven now. Its arrays keep growing as ticks arrive. */
  get currentTrace(): LapTrace | null {
    return this.current?.trace ?? null;
  }

  reset(): void {
    this.beenOnTrack = false;
    this.inStop = false;
    this.current = null;
    this.pending = null;
    this.recentOfficial = null;
  }

  officialLapTime(time: number): void {
    if (!(time > 0)) return;
    if (this.pending) {
      if (Math.abs(time - this.pending.estimate) < OFFICIAL_TIME_TOLERANCE) this.pending.official = time;
    } else {
      // Time stats can arrive just before the timing packet that bumps the lap counter.
      this.recentOfficial = time;
    }
  }

  push(tick: Tick): CompletedLap | null {
    let completed = this.flushPending(tick);
    const cur = this.current;

    if (cur && tick.lap === cur.lap) {
      if (tick.lapTime + 1 < cur.lastT) this.current = this.begin(tick); // lap clock reset (restart)
      this.append(this.current!, tick);
      return completed;
    }

    if (cur && tick.lap === cur.lap + 1 && cur.trace.t.length > 0) {
      if (this.pending) completed = this.finalise(this.pending.lap, this.pending.official ?? this.pending.estimate);
      const estimate = Math.max(cur.lastT, cur.lastT + this.tickInterval - Math.max(0, tick.lapTime));
      const official =
        this.recentOfficial !== null && Math.abs(this.recentOfficial - estimate) < OFFICIAL_TIME_TOLERANCE
          ? this.recentOfficial
          : null;
      this.pending = { lap: cur, estimate, official };
      this.recentOfficial = null;
    }

    this.current = this.begin(tick);
    this.append(this.current, tick);
    return completed;
  }

  private flushPending(tick: Tick): CompletedLap | null {
    const p = this.pending;
    if (!p) return null;
    if (p.official !== null || tick.lapTime > OFFICIAL_TIME_TOLERANCE || tick.lap !== p.lap.lap + 1) {
      this.pending = null;
      return this.finalise(p.lap, p.official ?? p.estimate);
    }
    return null;
  }

  private begin(tick: Tick): LapInProgress {
    return {
      lap: tick.lap,
      startedAt: tick.at,
      trace: emptyTrace(),
      startedAtLine: false,
      startedInPit: false,
      enteredPit: false,
      invalid: false,
      lastT: -Infinity,
      lastD: -Infinity,
      sector: null,
      splits: [],
      topSpeed: 0,
      tyreTempSum: [0, 0, 0, 0],
      tyrePressureSum: [0, 0, 0, 0],
      tyreSamples: 0,
      tyreWear: [0, 0, 0, 0],
      fuelStart: null,
      fuelEnd: null,
      offTrackCount: 0,
      wasOff: false,
      pit: { lane: 0, stationary: 0, fuelAdded: 0, changed: new Set(), flags: [], fuel: null, temps: null, wear: null },
      position: 0,
      gapAhead: null,
      gapBehind: null,
      conditions: null,
    };
  }

  /** Time in the pit lane, fuel put in and tyres swapped, from one tick to the next. */
  private accountPit(lap: LapInProgress, tick: Tick, dt: number): void {
    const pit = lap.pit;
    if (tick.flag && tick.flag !== 'none' && !pit.flags.includes(tick.flag)) pit.flags.push(tick.flag);
    if (tick.pitMode === 'none') {
      if (tick.speed > 5) this.beenOnTrack = true;
      this.inStop = false;
    } else if (GARAGE.has(tick.pitMode)) {
      this.beenOnTrack = false;
      this.inStop = false;
    } else if (this.beenOnTrack && PIT_ENTRY.has(tick.pitMode)) {
      this.inStop = true;
    }
    const inLane = this.inStop;
    if (inLane) {
      if (dt > 0 && dt < 0.5) {
        pit.lane += dt;
        if (tick.speed < STATIONARY) pit.stationary += dt;
      }
      if (pit.fuel !== null && tick.fuelLitres > pit.fuel + 0.01) pit.fuelAdded += tick.fuelLitres - pit.fuel;
      for (let w = 0; w < 4; w++) {
        const jumped = pit.temps !== null && pit.temps[w] > 0 && Math.abs(tick.tyreTempC[w] - pit.temps[w]) > TYRE_SWAP_JUMP;
        const renewed = pit.wear !== null && tick.tyreWear[w] < pit.wear[w] - TYRE_SWAP_WEAR;
        if (jumped || renewed) pit.changed.add(w);
      }
    }
    pit.fuel = inLane ? tick.fuelLitres : null;
    pit.temps = inLane ? [...tick.tyreTempC] : null;
    pit.wear = inLane ? [...tick.tyreWear] : null;
  }

  private append(lap: LapInProgress, tick: Tick): void {
    const t = tick.lapTime;
    const first = lap.trace.t.length === 0;
    if (first) {
      // Just after the line the game can still report last lap's distance for a moment.
      if (this.trackLength > 0 && tick.lapDistance > this.trackLength * 0.5 && t < 5) return;
      lap.startedAtLine = t < 3 && tick.lapDistance < 150;
      lap.startedInPit = LEAVING_PITS.has(tick.pitMode);
      lap.fuelStart = tick.fuelLitres;
    } else if (!lap.startedInPit && ENTERING_PITS.has(tick.pitMode)) {
      // Returning to the garage as a lap begins can take a moment to show: that lap is leaving the garage, not coming in.
      if (tick.pitMode === 'inGarage' && lap.lastT < GARAGE_RETURN) lap.startedInPit = true;
      else lap.enteredPit = true;
    }
    lap.invalid ||= tick.lapInvalidated;

    if (t <= lap.lastT) return; // duplicate or paused
    if (!first) {
      const dt = t - lap.lastT;
      if (dt > 0 && dt < 0.5) this.tickInterval = this.tickInterval * 0.9 + dt * 0.1;
    }
    this.accountPit(lap, tick, first ? 0 : t - lap.lastT);
    lap.position = tick.position ?? 0;
    lap.gapAhead = tick.gapAhead ?? null;
    lap.gapBehind = tick.gapBehind ?? null;
    lap.conditions = this.conditions;

    // The game only sends whole metres, and at speed the car covers more than a
    // metre per tick. Dead-reckon from speed, then keep the estimate inside the
    // metre the game reported so it can never drift.
    const whole = tick.lapDistance;
    let d = first ? whole : lap.lastD + tick.speed * (t - lap.lastT);
    if (!(d >= whole)) d = whole;
    else if (d > whole + 0.999) d = whole + 0.999;
    if (d < lap.lastD && lap.lastD - d < 2) d = lap.lastD;

    if (lap.sector === null || t < 1) {
      lap.sector = tick.sector;
    } else if (tick.sector !== lap.sector) {
      lap.splits.push(t);
      lap.sector = tick.sector;
    }

    if (first && lap.startedAtLine && t > 0) {
      // The game's lap clock and lap distance both start at the line: anchor the trace there.
      pushSample(lap.trace, 0, 0, tick);
    }
    pushSample(lap.trace, t, d, tick);

    lap.topSpeed = Math.max(lap.topSpeed, tick.speed);
    for (let w = 0; w < 4; w++) {
      lap.tyreTempSum[w] += tick.tyreTempC[w];
      lap.tyrePressureSum[w] += tick.tyrePressureKPa[w];
    }
    lap.tyreSamples++;
    lap.tyreWear = tick.tyreWear;
    lap.fuelEnd = tick.fuelLitres;
    const isOff = tick.offWheels >= 2;
    if (isOff && !lap.wasOff) lap.offTrackCount++;
    lap.wasOff = isOff;
    lap.lastT = t;
    lap.lastD = d;
  }

  private finalise(lap: LapInProgress, lapTime: number): CompletedLap {
    const tr = lap.trace;
    const n = tr.t.length;
    if (n > 0 && this.trackLength > 0 && lap.startedAtLine && lap.lastD > this.trackLength - 150 && lapTime > lap.lastT) {
      // Close the trace exactly on the line so distance-based comparisons line up.
      for (const values of Object.values(tr)) values.push(values[n - 1]);
      tr.t[n] = lapTime;
      tr.d[n] = Math.max(this.trackLength, tr.d[n - 1]);
    }

    const kind: LapKind = lap.startedInPit ? 'out' : lap.enteredPit ? 'in' : lap.startedAtLine ? 'flying' : 'partial';
    const [s1, s2] = lap.splits;
    const sectors: LapSummary['sectors'] =
      lap.splits.length === 2 && s2 > s1 && lapTime > s2 ? [s1, s2 - s1, lapTime - s2] : [null, null, null];
    const samples = Math.max(1, lap.tyreSamples);

    return {
      trace: tr,
      summary: {
        lap: lap.lap,
        lapTime: lapTime > 0 ? lapTime : null,
        sectors,
        valid: !lap.invalid,
        kind,
        startedAt: lap.startedAt,
        topSpeed: lap.topSpeed,
        fuelUsed:
          lap.fuelStart !== null && lap.fuelEnd !== null && lap.fuelStart >= lap.fuelEnd
            ? lap.fuelStart - lap.fuelEnd
            : null,
        tyreTempAvg: lap.tyreTempSum.map((v) => v / samples) as Quad,
        tyrePressureAvg: lap.tyrePressureSum.map((v) => v / samples) as Quad,
        tyreWear: lap.tyreWear,
        offTrackCount: lap.offTrackCount,
        sampleCount: tr.t.length,
        context: lapContext(lap),
      },
    };
  }
}

function lapContext(lap: LapInProgress): LapContext {
  const c = lap.conditions;
  return {
    position: lap.position,
    cars: c?.cars ?? 0,
    gapAhead: lap.gapAhead,
    gapBehind: lap.gapBehind,
    airC: c?.airC ?? 0,
    trackC: c?.trackC ?? 0,
    rain: c?.rain ?? 0,
    fuel: lap.fuelEnd ?? 0,
    pitLane: lap.pit.lane,
    pitStationary: lap.pit.stationary,
    fuelAdded: lap.pit.fuelAdded,
    tyresChanged: lap.pit.changed.size,
    flags: lap.pit.flags,
  };
}
