/**
 * Automobilista 2: decodes its Project CARS 2 UDP packets and merges telemetry
 * and timings into ticks for the car being viewed, plus the slower-changing
 * session context (track, car, game state, weather).
 */
import {
  KERB_TERRAIN,
  OFF_TRACK_TERRAIN,
  PARTICIPANTS_PER_PACKET,
  TyreFlag,
} from '../../shared/protocol/constants.ts';
import { decodePacket } from '../../shared/protocol/decode.ts';
import type { ParticipantTiming, TelemetryPacket, TimingsPacket } from '../../shared/protocol/types.ts';
import type { Quad } from '../../shared/model/types.ts';
import { emptyContext, type FeedEvents, type GameFeed } from './feed.ts';
import type { SessionContext, Tick } from './hub.ts';

const G = 9.80665;

const PRIMING_ORDER: readonly string[] = ['gameState', 'race', 'participants', 'vehicleNames', 'classNames', 'timeStats'];

const quad = (values: number[], scale = 1): Quad => [
  values[0] * scale,
  values[1] * scale,
  values[2] * scale,
  values[3] * scale,
];

/**
 * AMS2's header documents tyre pressure as PSI, while PC2-era data looks like
 * kPa. Racing pressures are ~20-40 psi or ~140-280 kPa, so size tells them apart.
 */
function pressureScale(values: number[]): number {
  const max = Math.max(...values);
  return max > 0 && max < 70 ? 6.894757 : 1;
}

/** A gap AMS2 sends as seconds, or nothing when there's no car there. */
function gap(seconds: number | undefined): number | null {
  return seconds !== undefined && seconds > 0 && seconds < 3600 ? seconds : null;
}

export function toTick(
  t: TelemetryPacket,
  p: ParticipantTiming,
  viewedIndex: number,
  at: number,
  timings?: Pick<TimingsPacket, 'splitTimeAhead' | 'splitTimeBehind'>,
): Tick {
  let offWheels = 0;
  let kerbMask = 0;
  t.terrain.forEach((material, w) => {
    if (OFF_TRACK_TERRAIN.has(material)) offWheels++;
    if (KERB_TERRAIN.has(material)) kerbMask |= 1 << w;
  });
  return {
    at,
    viewedIndex,
    lap: p.currentLap,
    lapTime: p.currentTime,
    lapDistance: p.currentLapDistance,
    sector: p.sector,
    lapInvalidated: p.lapInvalidated,
    pitMode: p.pitMode,
    raceState: p.raceState,
    position: p.racePosition,
    gapAhead: gap(timings?.splitTimeAhead),
    gapBehind: gap(timings?.splitTimeBehind),
    flag: p.flagColour,
    speed: t.speed,
    throttle: t.throttle / 255,
    brake: t.brake / 255,
    clutch: t.clutch / 255,
    steering: t.steering / 127,
    gear: t.gear,
    numGears: t.numGears,
    rpm: t.rpm,
    maxRpm: t.maxRpm,
    x: t.fullPosition[0],
    y: t.fullPosition[1],
    z: t.fullPosition[2],
    latG: t.localAcceleration[0] / G,
    lonG: -t.localAcceleration[2] / G,
    offWheels,
    kerbMask,
    steeringInput: t.unfilteredSteering / 127,
    throttleInput: t.unfilteredThrottle / 255,
    yawRate: t.angularVelocity[1],
    vLat: t.localVelocity[0],
    vLon: t.localVelocity[2],
    vertG: t.localAcceleration[1] / G,
    pitch: t.orientation[0],
    roll: t.orientation[2],
    suspensionTravel: quad(t.suspensionTravel),
    damperVelocity: quad(t.suspensionVelocity),
    rideHeight: quad(t.rideHeight),
    wheelRps: quad(t.tyreRps),
    groundedMask: t.tyreFlags.reduce((mask, flags, w) => mask | ((flags & TyreFlag.OnGround ? 1 : 0) << w), 0),
    fuelLitres: t.fuelLevel * t.fuelCapacity,
    fuelCapacity: t.fuelCapacity,
    tyreTempC: quad(t.tyreTemp),
    tyrePressureKPa: quad(t.airPressure, pressureScale(t.airPressure)),
    tyreWear: quad(t.tyreWear, 1 / 255),
    brakeTempC: quad(t.brakeTempCelsius),
    compound: t.tyreCompound[0] ?? '',
  };
}

/** Every AMS2 packet is a Project CARS 2 struct with a 12-byte header; ACC frames start "ACC". */
const isAccFrame = (bytes: Uint8Array) => bytes[0] === 0x41 && bytes[1] === 0x43 && bytes[2] === 0x43;

export class Ams2Feed implements GameFeed {
  readonly game = 'ams2' as const;
  readonly context: SessionContext = emptyContext();

  /** Latest copy of each slow-changing packet, so a recording started mid-session stands alone. */
  private readonly latestRaw = new Map<string, Uint8Array>();
  private timings: TimingsPacket | null = null;
  private viewedIndex = 0;
  private lastOfficialLapTime = -1;
  private readonly names = new Map<number, string>();
  private readonly vehicles = new Map<number, { name: string; classIndex: number }>();
  private readonly classes = new Map<number, string>();

  get inSession(): boolean {
    return this.context.gameState !== 'exited' && this.context.gameState !== 'frontEnd';
  }

  get driving(): boolean {
    return this.context.gameState === 'playing' || this.context.gameState === 'menuTimeTicking';
  }

  accepts(bytes: Uint8Array): boolean {
    return !isAccFrame(bytes);
  }

  reset(): void {
    Object.assign(this.context, emptyContext());
    this.latestRaw.clear();
    this.timings = null;
    this.viewedIndex = 0;
    this.lastOfficialLapTime = -1;
    this.names.clear();
    this.vehicles.clear();
    this.classes.clear();
  }

  /** Track, names, game state and time stats as last received, in a sensible replay order. */
  primingPackets(): Uint8Array[] {
    const rank = (key: string) => PRIMING_ORDER.indexOf(key.slice(0, key.indexOf(':')) as (typeof PRIMING_ORDER)[number]);
    return [...this.latestRaw.entries()]
      .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
      .map(([, bytes]) => bytes);
  }

  ingest(bytes: Uint8Array, at: number, events: FeedEvents): string | null {
    const packet = decodePacket(bytes);
    if (!packet) return null;
    if (PRIMING_ORDER.includes(packet.kind)) {
      this.latestRaw.set(`${packet.kind}:${packet.header.partialPacketIndex}`, bytes.slice());
    }
    const ctx = this.context;

    switch (packet.kind) {
      case 'race': {
        const r = packet.data;
        const location = r.translatedTrackLocation || r.trackLocation;
        const variation = r.translatedTrackVariation || r.trackVariation;
        if (location && r.trackLength > 0) ctx.track = { location, variation, length: r.trackLength };
        break;
      }
      case 'gameState':
        ctx.gameState = packet.data.gameState;
        ctx.sessionState = packet.data.sessionState;
        ctx.ambientC = packet.data.ambientTemperature;
        ctx.trackC = packet.data.trackTemperature;
        ctx.rain = packet.data.rainDensity / 255;
        break;
      case 'participants': {
        const base = Math.max(0, packet.header.partialPacketIndex - 1) * PARTICIPANTS_PER_PACKET;
        packet.data.name.forEach((name, i) => {
          if (name) this.names.set(base + i, name);
        });
        this.refreshNames();
        break;
      }
      case 'vehicleNames':
        for (const v of packet.data.vehicles) if (v.name) this.vehicles.set(v.index, v);
        this.refreshNames();
        break;
      case 'classNames':
        for (const c of packet.data.classes) if (c.name) this.classes.set(c.classIndex, c.name);
        this.refreshNames();
        break;
      case 'timings': {
        const carIndex = packet.data.participants[this.viewedIndex]?.carIndex;
        const carChanged = carIndex !== this.timings?.participants[this.viewedIndex]?.carIndex;
        this.timings = packet.data;
        ctx.numParticipants = Math.max(0, packet.data.numParticipants);
        if (carChanged) this.refreshNames();
        break;
      }
      case 'timeStats': {
        const stats = packet.data.participants[this.viewedIndex];
        if (stats && stats.lastLapTime > 0 && Math.abs(stats.lastLapTime - this.lastOfficialLapTime) > 1e-4) {
          this.lastOfficialLapTime = stats.lastLapTime;
          events.officialLapTime(stats.lastLapTime);
        }
        break;
      }
      case 'telemetry': {
        const index = packet.data.viewedParticipantIndex;
        if (index >= 0 && index !== this.viewedIndex) {
          this.viewedIndex = index;
          this.refreshNames();
        }
        const participant = this.timings?.participants[this.viewedIndex];
        if (!participant) break;
        events.tick(toTick(packet.data, participant, this.viewedIndex, at, this.timings ?? undefined));
        break;
      }
    }
    return packet.kind;
  }

  private refreshNames(): void {
    // Vehicles are keyed by the index in each participant's timing entry. AMS2 fills it in
    // for AI cars but not for the player, so the player's car usually stays unknown.
    const carIndex = this.timings?.participants[this.viewedIndex]?.carIndex;
    const vehicle = carIndex === undefined ? undefined : this.vehicles.get(carIndex);
    this.context.driver = this.names.get(this.viewedIndex) ?? '';
    this.context.car = vehicle?.name ?? '';
    this.context.carClass = vehicle ? (this.classes.get(vehicle.classIndex) ?? '') : '';
    this.context.vehicles = [...new Set([...this.vehicles.values()].map((v) => v.name))].sort();
  }
}
