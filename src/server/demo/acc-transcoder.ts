/**
 * Turns the demo simulator's AMS2 packets into the frames ACC's shared-memory
 * bridge would send for the same driving, converting every unit and axis the way
 * ACC has them. It lets the ACC path be tested end to end, and watched with
 * `npm run demo -- --game acc`, on a computer without ACC.
 */
import { encodeAccFrame, encodeAccStatic, type AccGraphics, type AccPhysics } from '../../shared/acc/frames.ts';
import { decodePacket } from '../../shared/protocol/decode.ts';
import type { ParticipantTiming, RacePacket } from '../../shared/protocol/types.ts';

const G = 9.80665;
const KPA_PER_PSI = 6.894757;

const SESSION_TYPE: Record<string, number> = { practice: 0, test: 0, qualify: 1, race: 2, formationLap: 2, timeAttack: 4 };
const STATUS: Record<string, number> = { playing: 2, menuTimeTicking: 2, paused: 3, replay: 1, frontEndReplay: 1 };

export interface AccTranscoderOptions {
  /**
   * Fill in the track's spline length. ACC itself leaves it empty, so this is off by
   * default: the app then measures the demo track as it would a circuit it doesn't know.
   */
  splineLength?: boolean;
  /**
   * Send steering, yaw rate, lateral and longitudinal g and forward speed with the
   * opposite signs. ACC doesn't document its signs, so the app learns them; this checks it does.
   */
  flipAxes?: boolean;
}

export class AccTranscoder {
  private readonly emit: (frame: Uint8Array) => void;
  private readonly splineLength: boolean;
  private readonly flip: 1 | -1;
  private race: RacePacket | null = null;
  private timing: ParticipantTiming | null = null;
  private gameState = 'playing';
  private sessionState = 'invalid';
  private ambient = 0;
  private trackTemp = 0;
  private driver = '';
  private car = '';
  private lastLapMs = 0;
  private bestLapMs = 0;
  private packetId = 0;
  private staticKey = '';

  constructor(emit: (frame: Uint8Array) => void, options: AccTranscoderOptions = {}) {
    this.emit = emit;
    this.splineLength = options.splineLength ?? false;
    this.flip = options.flipAxes ? -1 : 1;
  }

  /** Feed one AMS2 packet; frames come out through `emit`. */
  push(bytes: Uint8Array): void {
    const packet = decodePacket(bytes);
    if (!packet) return;
    switch (packet.kind) {
      case 'race':
        this.race = packet.data;
        break;
      case 'gameState':
        this.gameState = packet.data.gameState;
        this.sessionState = packet.data.sessionState;
        this.ambient = packet.data.ambientTemperature;
        this.trackTemp = packet.data.trackTemperature;
        break;
      case 'participants':
        this.driver = packet.data.name[0] || this.driver;
        break;
      case 'vehicleNames':
        this.car = packet.data.vehicles[0]?.name || this.car;
        break;
      case 'timings':
        this.timing = packet.data.participants[0] ?? null;
        break;
      case 'timeStats': {
        const stats = packet.data.participants[0];
        if (stats && stats.lastLapTime > 0) this.lastLapMs = Math.round(stats.lastLapTime * 1000);
        if (stats && stats.fastestLapTime > 0) this.bestLapMs = Math.round(stats.fastestLapTime * 1000);
        break;
      }
      case 'telemetry': {
        const t = packet.data;
        const p = this.timing;
        const clock = t.tickCount ?? 0;
        this.sendStatic(clock, t.maxRpm, t.fuelCapacity);
        if (!p || !this.race) break;
        // Values under 70 are PSI already (see the AMS2 feed).
        const psi = t.airPressure.map((v) => (v > 0 && v < 70 ? v : v / KPA_PER_PSI));
        const physics: Partial<AccPhysics> = {
          packetId: ++this.packetId,
          gas: t.throttle / 255,
          brake: t.brake / 255,
          clutch: t.clutch / 255,
          fuel: t.fuelLevel * t.fuelCapacity,
          gear: t.gear + 1,
          rpms: t.rpm,
          steerAngle: (t.steering / 127) * this.flip,
          speedKmh: t.speed * 3.6,
          // ACC: x lateral, y up, z longitudinal (+ accelerating); its car drives along +z.
          // Lateral g and yaw rate have the same signs as AMS2's (checked against ACC at Monza).
          accG: [
            (t.localAcceleration[0] / G) * this.flip,
            t.localAcceleration[1] / G,
            (-t.localAcceleration[2] / G) * this.flip,
          ],
          localVelocity: [t.localVelocity[0], t.localVelocity[1], -t.localVelocity[2] * this.flip],
          velocity: [t.worldVelocity[0], t.worldVelocity[1], -t.worldVelocity[2]],
          localAngularVel: [t.angularVelocity[0], t.angularVelocity[1] * this.flip, t.angularVelocity[2]],
          pitch: t.orientation[0],
          heading: t.orientation[1],
          roll: t.orientation[2],
          suspensionTravel: [...t.suspensionTravel] as AccPhysics['suspensionTravel'],
          wheelAngularSpeed: [...t.tyreRps] as AccPhysics['wheelAngularSpeed'],
          tyreCoreTemperature: [...t.tyreTemp] as AccPhysics['tyreCoreTemperature'],
          wheelsPressure: psi as AccPhysics['wheelsPressure'],
          brakeTemp: [...t.brakeTempCelsius] as AccPhysics['brakeTemp'],
          // ACC leaves this at zero: going off is only seen in the lap being invalidated.
          numberOfTyresOut: 0,
          airTemp: this.ambient,
          roadTemp: this.trackTemp,
          isEngineRunning: 1,
        };
        const pitBox = p.pitMode === 'inPit' || p.pitMode === 'inGarage';
        const pitLane = p.pitMode !== 'none' && !pitBox;
        const length = this.race.trackLength;
        const graphics: Partial<AccGraphics> = {
          packetId: this.packetId,
          status: STATUS[this.gameState] ?? 0,
          session: SESSION_TYPE[this.sessionState] ?? -1,
          completedLaps: Math.max(0, p.currentLap - 1),
          position: p.racePosition,
          iCurrentTime: Math.round(p.currentTime * 1000),
          iLastTime: this.lastLapMs || 2147483647,
          iBestTime: this.bestLapMs || 2147483647,
          isInPit: pitBox ? 1 : 0,
          isInPitLane: pitLane ? 1 : 0,
          currentSectorIndex: Math.max(0, p.sector - 1),
          normalizedCarPosition: length > 0 ? Math.min(1, p.currentLapDistance / length) : 0,
          activeCars: 1,
          // ACC's world is mirrored relative to AMS2's.
          carCoordinates: [t.fullPosition[0], t.fullPosition[1], -t.fullPosition[2]],
          carID: [7],
          playerCarID: 7,
          flag: 0,
          isValidLap: p.lapInvalidated ? 0 : 1,
          tyreCompound: 'dry_compound',
        };
        this.emit(encodeAccFrame(clock, physics, graphics));
        break;
      }
    }
  }

  private sendStatic(clock: number, maxRpm: number, maxFuel: number): void {
    const r = this.race;
    if (!r) return;
    const info = {
      smVersion: '1.9',
      acVersion: '1.10.2',
      numberOfSessions: 1,
      numCars: 1,
      carModel: this.car,
      track: r.trackLocation,
      trackConfiguration: r.trackVariation,
      playerName: this.driver,
      sectorCount: 3,
      maxRpm,
      maxFuel,
      trackSplineLength: this.splineLength ? r.trackLength : 0,
    };
    const key = JSON.stringify(info);
    if (key === this.staticKey) return;
    this.staticKey = key;
    this.emit(encodeAccStatic(clock, info));
  }
}
