/**
 * Assetto Corsa Competizione: turns shared-memory frames (see shared/acc/frames.ts)
 * into the same ticks and session context as AMS2's UDP packets.
 *
 * The two games describe the same things differently, so this is where they're
 * made to agree. See docs/acc.md for the sources behind each choice.
 *
 * - Timing. ACC gives a completed-lap count, the lap clock in milliseconds and the
 *   car's position along the lap as a fraction, where AMS2 gives a lap number,
 *   seconds and whole metres. ACC doesn't fill in the track's length, so the
 *   published length of each circuit turns the fraction into metres (an unknown
 *   circuit is measured as you drive). Near the line the lap count, lap clock and
 *   spline position don't all change at the same moment; each is kept with the lap
 *   it belongs to.
 * - Pages update at different rates. The physics page changes every physics step
 *   (about 333 a second), the graphics page (timing, position) once per rendered
 *   frame, so the lap clock and distance are carried forward between graphics
 *   updates using the bridge's clock.
 * - Axes and signs. AMS2's conventions are the app's: steering right is +1 and
 *   turns with negative yaw rate and negative lateral g, the car drives along −z in
 *   its own frame, and longitudinal g is + accelerating. ACC doesn't document its
 *   signs, so they're learned from the first corners driven: the car's direction
 *   of travel in the world says which way it's turning, and steering, yaw rate and
 *   lateral g are matched to it (see AxisCalibration).
 * - Maps. ACC's world is mirrored relative to AMS2's, so z is flipped and maps of
 *   clockwise circuits draw clockwise in both games.
 * - Channels ACC doesn't have. No suspension velocity (worked out from travel), no
 *   ride height, wheel contact, kerbs, off-track wheels or tyre wear (left at
 *   zero, which the analysis reads as "not available"), and no pit mode (worked
 *   out from the pit box and pit lane flags).
 */
import { decodeAccFrame, isAccFrame, type AccGraphics, type AccPhysics, type AccStatic } from '../../shared/acc/frames.ts';
import { ACC_FLAGS, ACC_SESSION_TYPES, ACC_STATUSES } from '../../shared/acc/layouts.ts';
import { accCarClass, accCarName, accTrackLength, accTrackName } from '../../shared/acc/names.ts';
import type { FlagColour, GameState, PitMode, SessionState } from '../../shared/protocol/constants.ts';
import type { Quad } from '../../shared/model/types.ts';
import { emptyContext, type FeedEvents, type GameFeed } from './feed.ts';
import type { SessionContext, Tick } from './hub.ts';

const PSI_TO_KPA = 6.894757;
/** Longest the lap clock or distance is carried forward without fresh timing, ms. */
const STALL_MS = 200;
/** How long the lap clock may run ahead of the lap count at the line before it's taken as a restart, ms. */
const LAP_COUNT_LAG_MS = 3000;

const GAME_STATE: Record<(typeof ACC_STATUSES)[number], GameState> = {
  off: 'frontEnd',
  replay: 'replay',
  live: 'playing',
  pause: 'paused',
};

const SESSION_STATE: Record<string, SessionState> = {
  practice: 'practice',
  qualify: 'qualify',
  race: 'race',
  hotlap: 'timeAttack',
  timeAttack: 'timeAttack',
  hotstint: 'timeAttack',
  hotlapSuperpole: 'qualify',
};

const FLAG: Record<(typeof ACC_FLAGS)[number], FlagColour> = {
  none: 'none',
  blue: 'blue',
  yellow: 'yellow',
  black: 'black',
  white: 'whiteSlowCar',
  chequered: 'chequered',
  penalty: 'black',
  green: 'green',
  orange: 'blackOrangeCircle',
};

/** Rain intensity runs from 0 (none) to 5 (thunderstorm). */
const RAIN_STEPS = 5;

const quad = (values: number[], scale = 1): Quad => [
  (values[0] ?? 0) * scale,
  (values[1] ?? 0) * scale,
  (values[2] ?? 0) * scale,
  (values[3] ?? 0) * scale,
];

const wrapAngle = (a: number) => (a > Math.PI ? a - 2 * Math.PI : a < -Math.PI ? a + 2 * Math.PI : a);
const sign = (v: number): 1 | -1 => (v < 0 ? -1 : 1);

/** Original Assetto Corsa uses the same shared-memory names with different pages; its versions start "1.7". */
export const isOriginalAssettoCorsa = (info: AccStatic) => info.smVersion.startsWith('1.7');

/**
 * Learns ACC's sign conventions from driving, by matching each channel to which way
 * the car is actually turning and speeding up. ACC doesn't document them; the
 * starting values are what driving ACC 1.10 at Monza showed (every channel already
 * agrees with the app), and they're checked again in the first corners of every run
 * in case a version changes them. Once learned, they're kept while the app runs.
 */
export class AxisCalibration {
  /** Multipliers that turn ACC's raw channels into the app's conventions. */
  steering: 1 | -1 = 1;
  yaw: 1 | -1 = 1;
  lateral: 1 | -1 = 1;
  longitudinal: 1 | -1 = 1;
  /** −1 when ACC's car drives along +z in its own frame, as expected. */
  forward: 1 | -1 = -1;
  turningLearned = false;
  speedLearned = false;
  forwardLearned = false;

  private turnSamples = 0;
  private speedSamples = 0;
  private forwardSamples = 0;
  private yawEvidence = 0;
  private steerEvidence = 0;
  private lateralEvidence = 0;
  private longitudinalEvidence = 0;
  private forwardEvidence = 0;
  private previous: { clock: number; heading: number; speed: number } | null = null;

  get learned(): boolean {
    return this.turningLearned && this.speedLearned && this.forwardLearned;
  }

  /** One physics sample. `worldHeading` is the direction of travel, in the app's (flipped) world. */
  observe(p: AccPhysics, worldHeading: number, speed: number, clock: number): void {
    const prev = this.previous;
    this.previous = { clock, heading: worldHeading, speed };
    if (this.learned || !prev) return;
    const dt = (clock - prev.clock) / 1000;
    if (!(dt > 0 && dt < 0.1) || speed < 15 || prev.speed < 15) return;

    if (!this.forwardLearned) {
      this.forwardEvidence += p.localVelocity[2];
      if (++this.forwardSamples >= 30) {
        // The app's car drives along −z.
        this.forward = this.forwardEvidence > 0 ? -1 : 1;
        this.forwardLearned = true;
      }
    }

    // Turning right is clockwise on the map: the direction of travel's angle falls, and
    // in the app's conventions yaw rate and lateral g go negative with it.
    const turn = wrapAngle(worldHeading - prev.heading) / dt;
    if (!this.turningLearned && Math.abs(turn) > 0.08 && Math.abs(p.steerAngle) > 0.01) {
      this.yawEvidence += p.localAngularVel[1] * turn;
      this.lateralEvidence += p.accG[0] * turn;
      this.steerEvidence += p.steerAngle * p.localAngularVel[1];
      if (++this.turnSamples >= 90) {
        this.yaw = sign(this.yawEvidence);
        this.lateral = sign(this.lateralEvidence);
        // Steering right goes with negative yaw rate.
        this.steering = sign(-this.steerEvidence * this.yaw);
        this.turningLearned = true;
      }
    }

    const accel = (speed - prev.speed) / dt;
    if (!this.speedLearned && Math.abs(accel) > 3) {
      this.longitudinalEvidence += p.accG[2] * accel;
      if (++this.speedSamples >= 60) {
        this.longitudinal = sign(this.longitudinalEvidence);
        this.speedLearned = true;
      }
    }
  }

  describe(): string {
    const s = (v: 1 | -1) => (v > 0 ? 'as sent' : 'flipped');
    return `steering ${s(this.steering)}, yaw rate ${s(this.yaw)}, lateral g ${s(this.lateral)}, longitudinal g ${s(this.longitudinal)}, forward along ${this.forward < 0 ? '+z' : '−z'}`;
  }
}

export interface AccFeedOptions {
  /** Called once, when ACC's sign conventions have been learned from driving. */
  onAxesLearned?: (description: string) => void;
}

export class AccFeed implements GameFeed {
  readonly game = 'acc' as const;
  readonly context: SessionContext = emptyContext();
  /** Kept through resets: these are facts about ACC, not about a session. */
  readonly axes = new AxisCalibration();
  private readonly onAxesLearned: ((description: string) => void) | undefined;
  private axesReported = false;

  constructor(options: AccFeedOptions = {}) {
    this.onAxesLearned = options.onAxesLearned;
  }
  /** Lengths measured for circuits missing from the table, by ACC's track id. */
  private readonly measuredLengths = new Map<string, number>();

  private info: AccStatic | null = null;
  private staticRaw: Uint8Array | null = null;
  private unsupported = false;
  private status: (typeof ACC_STATUSES)[number] = 'off';
  private lastPhysicsId: number | null = null;
  private lastOfficialLapTime = -1;
  private lastOfficialLaps = -1;
  /** The lap clock reset at the line before the lap count caught up: when, by the bridge's clock. */
  private readonly line = { laps: -1, ms: -1, position: 0, aheadSince: null as number | null };
  /** Where the game's lap clock last changed, to carry it forward between graphics updates. */
  private readonly lapClock = { ms: -1, lap: -1, changedAt: 0, start: 0 };
  /** Keeps the spline position on the right side of the line for the lap being driven. */
  private readonly spline = { lap: -1, offset: 0, last: 0 };
  /** The distance last reported by the game and when, to carry it forward between graphics updates. */
  private readonly distance = { fraction: Number.NaN, metres: 0, changedAt: 0 };
  /** Measuring an unknown circuit: metres driven against the fraction of a lap they covered. */
  private readonly measuring = { metres: 0, fraction: 0, position: Number.NaN };
  private previous: { clock: number; travel: Quad; speed: number } | null = null;
  private pit: PitMode = 'none';

  get inSession(): boolean {
    return !this.unsupported && this.status !== 'off';
  }

  get driving(): boolean {
    return !this.unsupported && this.status === 'live';
  }

  accepts(bytes: Uint8Array): boolean {
    return isAccFrame(bytes);
  }

  reset(): void {
    Object.assign(this.context, emptyContext());
    this.info = null;
    this.staticRaw = null;
    this.unsupported = false;
    this.status = 'off';
    this.lastPhysicsId = null;
    this.lastOfficialLapTime = -1;
    this.lastOfficialLaps = -1;
    Object.assign(this.line, { laps: -1, ms: -1, position: 0, aheadSince: null });
    Object.assign(this.lapClock, { ms: -1, lap: -1, changedAt: 0, start: 0 });
    Object.assign(this.spline, { lap: -1, offset: 0, last: 0 });
    Object.assign(this.distance, { fraction: Number.NaN, metres: 0, changedAt: 0 });
    Object.assign(this.measuring, { metres: 0, fraction: 0, position: Number.NaN });
    this.previous = null;
    this.pit = 'none';
  }

  primingPackets(): Uint8Array[] {
    return this.staticRaw ? [this.staticRaw] : [];
  }

  ingest(bytes: Uint8Array, at: number, events: FeedEvents): string | null {
    const frame = decodeAccFrame(bytes);
    if (!frame) return null;
    if (frame.kind === 'static') {
      this.staticRaw = bytes.slice();
      this.unsupported = isOriginalAssettoCorsa(frame.info);
      if (this.info?.track !== frame.info.track) Object.assign(this.measuring, { metres: 0, fraction: 0, position: Number.NaN });
      this.info = frame.info;
      this.applyStatic();
      return this.unsupported ? 'static (Assetto Corsa, not supported)' : 'static';
    }
    if (this.unsupported) return 'frame (Assetto Corsa, not supported)';

    const { physics, graphics, clock } = frame;
    this.status = ACC_STATUSES[graphics.status] ?? 'off';
    this.applyGraphics(graphics, physics);
    this.officialLapTime(graphics, events);

    // A frame is sent at least twice a second even when nothing has changed (paused, in the
    // menus). Only a new physics step is a new sample.
    const fresh = physics.packetId !== this.lastPhysicsId;
    this.lastPhysicsId = physics.packetId;
    if (!fresh || this.status === 'off') return 'frame';
    const tick = this.toTick(physics, graphics, clock, at);
    if (tick) events.tick(tick);
    return 'frame';
  }

  /** The track's length in metres: from ACC if it ever fills it in, the table, or measured. */
  private trackLength(): number | null {
    const info = this.info;
    if (!info?.track) return null;
    if (info.trackSplineLength > 100) return info.trackSplineLength;
    return accTrackLength(info.track) ?? this.measuredLengths.get(info.track.toLowerCase()) ?? null;
  }

  private applyStatic(): void {
    const ctx = this.context;
    const info = this.info!;
    const length = this.trackLength();
    // ACC has one layout per circuit. Its trackConfiguration isn't used: it holds the
    // placeholder "track config".
    ctx.track = info.track && length ? { location: accTrackName(info.track), variation: '', length } : null;
    ctx.car = info.carModel ? accCarName(info.carModel) : '';
    ctx.carClass = info.carModel ? accCarClass(info.carModel) : '';
    ctx.vehicles = ctx.car ? [ctx.car] : [];
    ctx.driver = [info.playerName, info.playerSurname].filter(Boolean).join(' ') || info.playerNick;
  }

  private applyGraphics(g: AccGraphics, p: AccPhysics): void {
    const ctx = this.context;
    ctx.gameState = GAME_STATE[this.status];
    ctx.sessionState = SESSION_STATE[ACC_SESSION_TYPES[g.session] ?? ''] ?? 'invalid';
    ctx.ambientC = p.airTemp;
    ctx.trackC = p.roadTemp;
    ctx.rain = Math.max(0, Math.min(1, g.rainIntensity / RAIN_STEPS));
    ctx.numParticipants = Math.max(0, g.activeCars);
  }

  /** ACC sets the last lap time as each lap completes, sometimes a moment after the lap count. */
  private officialLapTime(g: AccGraphics, events: FeedEvents): void {
    const laps = g.completedLaps;
    if (laps < this.lastOfficialLaps) this.lastOfficialLapTime = -1; // a new session or a restart
    this.lastOfficialLaps = laps;
    // ACC fills "no time" with a huge number rather than zero.
    if (!(g.iLastTime > 0 && g.iLastTime < 3_600_000) || g.iLastTime === this.lastOfficialLapTime) return;
    const first = this.lastOfficialLapTime < 0 && laps === 0;
    this.lastOfficialLapTime = g.iLastTime;
    if (!first) events.officialLapTime(g.iLastTime / 1000);
  }

  /**
   * The lap being driven, 1-based. At the line ACC can reset the lap clock a moment before
   * it counts the lap; that moment already belongs to the new lap.
   */
  private lapNumber(g: AccGraphics, speed: number, clock: number): number {
    const l = this.line;
    const position = g.normalizedCarPosition;
    const nearLine = position > 0.97 || position < 0.03 || l.position > 0.97;
    if (g.completedLaps !== l.laps) l.aheadSince = null;
    else if (l.aheadSince === null && g.iCurrentTime + 1000 < l.ms && nearLine && speed > 10) l.aheadSince = clock;
    // The count never caught up: it was a restart, not the line.
    if (l.aheadSince !== null && clock - l.aheadSince > LAP_COUNT_LAG_MS) l.aheadSince = null;
    l.laps = g.completedLaps;
    l.ms = g.iCurrentTime;
    l.position = position;
    return g.completedLaps + 1 + (l.aheadSince !== null ? 1 : 0);
  }

  /** Seconds into the lap, carried forward with the bridge's clock while the graphics page catches up. */
  private lapTime(lap: number, g: AccGraphics, clock: number): number {
    const c = this.lapClock;
    if (g.iCurrentTime !== c.ms || lap !== c.lap) {
      const start = clock - g.iCurrentTime;
      const restarted = lap !== c.lap || g.iCurrentTime < c.ms || clock - c.changedAt > STALL_MS || start > c.start + STALL_MS;
      // Read later than written, so the earliest start seen this lap is the closest.
      c.start = restarted ? start : Math.min(c.start, start);
      c.ms = g.iCurrentTime;
      c.lap = lap;
      c.changedAt = clock;
    }
    // The game's lap clock has stopped (waiting in the pit box, or a stall): use it as it is.
    if (clock - c.changedAt > STALL_MS) return Math.max(0, c.ms) / 1000;
    return Math.max(c.ms, clock - c.start) / 1000;
  }

  /**
   * Fraction of the lap driven. ACC's spline starts close to, but not exactly on, the
   * timing line, so for a moment either side of it the fraction belongs to the other lap.
   */
  private lapFraction(lap: number, position: number, lapTime: number): number {
    const s = this.spline;
    if (lap !== s.lap) {
      s.lap = lap;
      // Over the line before the spline's start: still near 1 for a few metres.
      s.offset = position > 0.5 && lapTime < 30 ? -1 : 0;
    } else if (position < s.last - 0.5) {
      s.offset += 1; // the spline started again before the line
    } else if (position > s.last + 0.5) {
      s.offset -= 1; // backwards over the spline's start
    }
    s.last = position;
    return position + s.offset;
  }

  private lapDistance(length: number, fraction: number, speed: number, clock: number): number {
    const d = this.distance;
    if (fraction !== d.fraction) {
      d.fraction = fraction;
      d.metres = fraction * length;
      d.changedAt = clock;
      return Math.max(0, Math.floor(d.metres));
    }
    const ahead = Math.min(clock - d.changedAt, STALL_MS) / 1000;
    return Math.max(0, Math.floor(d.metres + speed * ahead));
  }

  /**
   * A circuit missing from the table is measured: the distance driven over a quarter of a
   * lap, against the fraction of the lap it covered. The position doesn't change on every
   * sample (the graphics page updates less often), so every sample's distance counts, and
   * anything odd (stopping, reversing, a jump back to the pits) starts the measurement again.
   * The car's line is a little longer than the spline, which is close enough to line laps up.
   */
  private measure(position: number, speed: number, dt: number): void {
    const info = this.info;
    if (!info?.track || this.trackLength()) return;
    const m = this.measuring;
    const step = Number.isNaN(m.position) ? Number.NaN : wrapAngle((position - m.position) * 2 * Math.PI) / (2 * Math.PI);
    m.position = position;
    if (!(dt > 0 && dt < 0.25) || speed < 5 || !(step >= 0 && step < 0.01)) {
      m.metres = 0;
      m.fraction = 0;
      return;
    }
    m.metres += speed * dt;
    m.fraction += step;
    if (m.fraction >= 0.25) {
      this.measuredLengths.set(info.track.toLowerCase(), Math.round(m.metres / m.fraction));
      this.applyStatic();
    }
  }

  /**
   * ACC says whether the car is in its pit box and whether it's in the pit lane, not
   * which way it's going. Coming from the box, or starting a lap in the lane, it's leaving.
   */
  private pitMode(g: AccGraphics, lapTime: number): PitMode {
    if (g.isInPit) this.pit = 'inPit';
    else if (g.isInPitLane) {
      const leaving = this.pit === 'inPit' || this.pit === 'drivingOutOfPits' || (this.pit === 'none' && lapTime < 10);
      this.pit = leaving ? 'drivingOutOfPits' : 'drivingIntoPits';
    } else this.pit = 'none';
    return this.pit;
  }

  private playerPosition(g: AccGraphics): [number, number, number] {
    let index = g.carID.indexOf(g.playerCarID);
    if (index < 0 || index >= 60) index = 0;
    const c = g.carCoordinates;
    // ACC's world is mirrored relative to AMS2's: flip z so clockwise circuits draw clockwise.
    return [c[index * 3] ?? 0, c[index * 3 + 1] ?? 0, -(c[index * 3 + 2] ?? 0)];
  }

  private toTick(p: AccPhysics, g: AccGraphics, clock: number, at: number): Tick | null {
    const speed = Math.max(0, p.speedKmh / 3.6);
    const prev = this.previous;
    const dt = prev ? (clock - prev.clock) / 1000 : 0;
    this.measure(g.normalizedCarPosition, speed, dt);
    // Direction of travel in the app's world (z flipped, as for positions).
    this.axes.observe(p, Math.atan2(-p.velocity[2], p.velocity[0]), speed, clock);
    if (this.axes.learned && !this.axesReported) {
      this.axesReported = true;
      this.onAxesLearned?.(this.axes.describe());
    }

    const lap = this.lapNumber(g, speed, clock);
    const lapTime = this.lapTime(lap, g, clock);
    const length = this.trackLength() ?? 0;
    const fraction = this.lapFraction(lap, g.normalizedCarPosition, lapTime);
    const travel = quad(p.suspensionTravel);
    // No suspension velocity in ACC: the change in travel since the last sample.
    const damper: Quad =
      prev && dt > 0 && dt < 0.25 ? (travel.map((v, w) => (v - prev.travel[w]) / dt) as Quad) : [0, 0, 0, 0];
    this.previous = { clock, travel, speed };
    const [x, y, z] = this.playerPosition(g);
    const info = this.info;
    const a = this.axes;
    const steering = Math.max(-1, Math.min(1, p.steerAngle * a.steering));

    return {
      at,
      viewedIndex: 0,
      lap,
      lapTime,
      lapDistance: length > 0 ? this.lapDistance(length, fraction, speed, clock) : 0,
      sector: g.currentSectorIndex,
      // The first moments of a lap can still carry the last lap's flag; a lap really
      // invalidated then stays flagged afterwards.
      lapInvalidated: g.isValidLap === 0 && lapTime > 0.5,
      pitMode: this.pitMode(g, lapTime),
      raceState: 'racing',
      position: g.position,
      // Milliseconds: ahead is positive, behind negative, and zero when there's no car there.
      gapAhead: g.gapAhead > 0 ? g.gapAhead / 1000 : null,
      gapBehind: g.gapBehind !== 0 ? Math.abs(g.gapBehind) / 1000 : null,
      flag: FLAG[ACC_FLAGS[g.flag] ?? 'none'] ?? 'none',
      speed,
      throttle: p.gas,
      brake: p.brake,
      clutch: p.clutch,
      steering,
      // ACC counts reverse as 0 and neutral as 1.
      gear: p.gear - 1,
      numGears: 0,
      rpm: p.rpms,
      maxRpm: info?.maxRpm ?? 0,
      x,
      y,
      z,
      // ACC: x lateral, y vertical, z longitudinal, in g.
      latG: p.accG[0] * a.lateral,
      lonG: p.accG[2] * a.longitudinal,
      // ACC leaves numberOfTyresOut at zero; kept in case a later version fills it in.
      offWheels: Math.max(0, Math.min(4, p.numberOfTyresOut)),
      kerbMask: 0,
      steeringInput: steering,
      throttleInput: p.gas,
      yawRate: p.localAngularVel[1] * a.yaw,
      vLat: p.localVelocity[0],
      vLon: p.localVelocity[2] * a.forward,
      vertG: p.accG[1],
      pitch: p.pitch,
      roll: p.roll,
      suspensionTravel: travel,
      damperVelocity: damper,
      rideHeight: [0, 0, 0, 0],
      wheelRps: quad(p.wheelAngularSpeed),
      groundedMask: 0,
      fuelLitres: p.fuel,
      fuelCapacity: info?.maxFuel ?? 0,
      tyreTempC: quad(p.tyreCoreTemperature),
      tyrePressureKPa: quad(p.wheelsPressure, PSI_TO_KPA),
      tyreWear: [0, 0, 0, 0],
      brakeTempC: quad(p.brakeTemp),
      compound: g.tyreCompound,
    };
  }
}
