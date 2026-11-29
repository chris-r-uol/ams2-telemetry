/**
 * How ACC's shared memory travels to the app, and how it's recorded.
 *
 * The bridge (src/server/sources/acc-bridge.ps1) copies the pages out of shared
 * memory and writes them as frames. A frame is also what a recording stores and
 * a replay feeds back, exactly as AMS2's UDP packets are, so ACC sessions record
 * and replay on any computer.
 *
 *   offset  size
 *   0       4     "ACCF" (physics + graphics pages) or "ACCS" (static page)
 *   4       8     f64 LE: the bridge's clock when it read the pages, ms (only differences matter)
 *   12      2     u16 LE: length of the first page
 *   14      2     u16 LE: length of the second page (0 for "ACCS")
 *   16      …     the pages, byte for byte
 */
import { readStruct, writeStruct } from '../protocol/struct.ts';
import { GRAPHICS_LAYOUT, PAGE_SIZE, PHYSICS_LAYOUT, STATIC_LAYOUT } from './layouts.ts';

export const FRAME_HEADER_BYTES = 16;
export const FRAME_MAGIC = { frame: 'ACCF', static: 'ACCS' } as const;

type V3 = [number, number, number];
type V4 = [number, number, number, number];

export interface AccPhysics {
  packetId: number;
  gas: number;
  brake: number;
  fuel: number;
  gear: number;
  rpms: number;
  steerAngle: number;
  speedKmh: number;
  velocity: V3;
  accG: V3;
  wheelSlip: V4;
  wheelsPressure: V4;
  wheelAngularSpeed: V4;
  tyreCoreTemperature: V4;
  suspensionTravel: V4;
  tc: number;
  heading: number;
  pitch: number;
  roll: number;
  carDamage: number[];
  numberOfTyresOut: number;
  pitLimiterOn: number;
  abs: number;
  airTemp: number;
  roadTemp: number;
  localAngularVel: V3;
  brakeTemp: V4;
  clutch: number;
  brakeBias: number;
  localVelocity: V3;
  slipRatio: V4;
  slipAngle: V4;
  waterTemp: number;
  brakePressure: V4;
  padLife: V4;
  discLife: V4;
  isEngineRunning: number;
  kerbVibration: number;
}

export interface AccGraphics {
  packetId: number;
  status: number;
  session: number;
  completedLaps: number;
  position: number;
  iCurrentTime: number;
  iLastTime: number;
  iBestTime: number;
  sessionTimeLeft: number;
  isInPit: number;
  currentSectorIndex: number;
  lastSectorTime: number;
  numberOfLaps: number;
  tyreCompound: string;
  normalizedCarPosition: number;
  activeCars: number;
  /** x, y, z for each car, flattened. y is up. */
  carCoordinates: number[];
  carID: number[];
  playerCarID: number;
  flag: number;
  isInPitLane: number;
  surfaceGrip: number;
  TC: number;
  ABS: number;
  fuelXLap: number;
  usedFuel: number;
  iDeltaLapTime: number;
  iEstimatedLapTime: number;
  iSplit: number;
  isValidLap: number;
  rainIntensity: number;
  trackGripStatus: number;
  /** Milliseconds to the car ahead and behind. */
  gapAhead: number;
  gapBehind: number;
}

export interface AccStatic {
  smVersion: string;
  acVersion: string;
  numberOfSessions: number;
  numCars: number;
  carModel: string;
  track: string;
  playerName: string;
  playerSurname: string;
  playerNick: string;
  sectorCount: number;
  maxRpm: number;
  maxFuel: number;
  trackSplineLength: number;
  trackConfiguration: string;
  isOnline: number;
  dryTyresName: string;
  wetTyresName: string;
}

export type AccFrame =
  | { kind: 'frame'; clock: number; physics: AccPhysics; graphics: AccGraphics }
  | { kind: 'static'; clock: number; info: AccStatic };

const ascii = (bytes: Uint8Array, offset: number, length: number) =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

/** True for anything that starts like an ACC frame. */
export function isAccFrame(bytes: Uint8Array): boolean {
  return bytes.byteLength >= FRAME_HEADER_BYTES && bytes[0] === 0x41 && bytes[1] === 0x43 && bytes[2] === 0x43;
}

/**
 * A page as a view at least as long as the layout. ACC versions before 1.8 wrote
 * shorter pages; the fields they lack read as zero.
 */
function pageView(bytes: Uint8Array, offset: number, length: number, size: number): DataView {
  if (length >= size) return new DataView(bytes.buffer, bytes.byteOffset + offset, length);
  const padded = new Uint8Array(size);
  padded.set(bytes.subarray(offset, offset + length));
  return new DataView(padded.buffer);
}

export function decodeAccFrame(bytes: Uint8Array): AccFrame | null {
  if (!isAccFrame(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = ascii(bytes, 0, 4);
  const clock = view.getFloat64(4, true);
  const first = view.getUint16(12, true);
  const second = view.getUint16(14, true);
  if (FRAME_HEADER_BYTES + first + second > bytes.byteLength) return null;
  if (magic === FRAME_MAGIC.frame) {
    // Too short to hold the timing fields every ACC version has: not a frame we can use.
    if (first < 300 || second < 1200) return null;
    return {
      kind: 'frame',
      clock,
      physics: readStruct<AccPhysics>(pageView(bytes, FRAME_HEADER_BYTES, first, PAGE_SIZE.physics), PHYSICS_LAYOUT),
      graphics: readStruct<AccGraphics>(
        pageView(bytes, FRAME_HEADER_BYTES + first, second, PAGE_SIZE.graphics),
        GRAPHICS_LAYOUT,
      ),
    };
  }
  if (magic === FRAME_MAGIC.static) {
    if (first < 530) return null;
    return {
      kind: 'static',
      clock,
      info: readStruct<AccStatic>(pageView(bytes, FRAME_HEADER_BYTES, first, PAGE_SIZE.static), STATIC_LAYOUT),
    };
  }
  return null;
}

function frameBytes(magic: string, clock: number, pages: Uint8Array[]): Uint8Array {
  const total = FRAME_HEADER_BYTES + pages.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = magic.charCodeAt(i);
  view.setFloat64(4, clock, true);
  view.setUint16(12, pages[0]?.byteLength ?? 0, true);
  view.setUint16(14, pages[1]?.byteLength ?? 0, true);
  let offset = FRAME_HEADER_BYTES;
  for (const page of pages) {
    out.set(page, offset);
    offset += page.byteLength;
  }
  return out;
}

function page(layout: Parameters<typeof writeStruct>[1], size: number, value: object): Uint8Array {
  const bytes = new Uint8Array(size);
  writeStruct(new DataView(bytes.buffer), layout, value);
  return bytes;
}

/** A physics + graphics frame, as the bridge would send it. For the demo and tests. */
export function encodeAccFrame(clock: number, physics: Partial<AccPhysics>, graphics: Partial<AccGraphics>): Uint8Array {
  return frameBytes(FRAME_MAGIC.frame, clock, [
    page(PHYSICS_LAYOUT, PAGE_SIZE.physics, physics),
    page(GRAPHICS_LAYOUT, PAGE_SIZE.graphics, graphics),
  ]);
}

/** A static-page frame, as the bridge would send it. For the demo and tests. */
export function encodeAccStatic(clock: number, info: Partial<AccStatic>): Uint8Array {
  return frameBytes(FRAME_MAGIC.static, clock, [page(STATIC_LAYOUT, PAGE_SIZE.static, info)]);
}
