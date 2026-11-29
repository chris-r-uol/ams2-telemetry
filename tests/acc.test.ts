/**
 * Assetto Corsa Competizione: the shared-memory layouts, the frames the bridge
 * sends, and the whole pipeline driven by the demo simulator converted to ACC
 * frames, including switching between games.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  decodeAccFrame,
  encodeAccFrame,
  encodeAccStatic,
  FRAME_HEADER_BYTES,
  type AccGraphics,
  type AccPhysics,
} from '../src/shared/acc/frames.ts';
import { GRAPHICS_LAYOUT, PAGE_SIZE, PHYSICS_LAYOUT, STATIC_LAYOUT } from '../src/shared/acc/layouts.ts';
import { accCarClass, accCarName, accTrackLength, accTrackName } from '../src/shared/acc/names.ts';
import { fieldByteLength, layoutEnd, type Layout } from '../src/shared/protocol/struct.ts';
import { AnalysisService } from '../src/server/analysis-service.ts';
import { AccTranscoder, type AccTranscoderOptions } from '../src/server/demo/acc-transcoder.ts';
import { DemoSimulator } from '../src/server/demo/simulator.ts';
import { recordingGame, RecordingManager } from '../src/server/recordings.ts';
import { SessionManager } from '../src/server/session-manager.ts';
import { FrameReader } from '../src/server/sources/acc.ts';
import { SessionStore } from '../src/server/storage.ts';
import { GAME_QUIET_MS, TelemetryHub } from '../src/server/telemetry/hub.ts';
import type { LapSummary, SessionMeta } from '../src/shared/model/types.ts';

const tempDirs: string[] = [];
afterAll(() => tempDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ams2-coach-acc-'));
  tempDirs.push(dir);
  return dir;
};

/** The bridge's clock, from a frame's header. */
const frameClock = (frame: Uint8Array) => new DataView(frame.buffer, frame.byteOffset).getFloat64(4, true);

describe('ACC shared-memory layouts', () => {
  const pages: [string, Layout, number][] = [
    ['physics', PHYSICS_LAYOUT, PAGE_SIZE.physics],
    ['graphics', GRAPHICS_LAYOUT, PAGE_SIZE.graphics],
    ['static', STATIC_LAYOUT, PAGE_SIZE.static],
  ];

  it.each(pages)('%s: no two fields overlap, and it ends where the page does', (_name, layout, size) => {
    const sorted = [...layout].sort((a, b) => a.offset - b.offset);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i].offset, `${sorted[i].name} after ${sorted[i - 1].name}`).toBeGreaterThanOrEqual(
        sorted[i - 1].offset + fieldByteLength(sorted[i - 1]),
      );
    }
    expect(layoutEnd(layout)).toBe(size);
  });

  it.each(pages)('%s: numbers sit on 4-byte boundaries, as #pragma pack(4) puts them', (_name, layout) => {
    for (const field of layout) if (field.kind !== 'str') expect(field.offset % 4, field.name).toBe(0);
  });

  it('matches the offsets in Kunos’ documentation where padding follows a wide string', () => {
    const at = (layout: Layout, name: string) => layout.find((f) => f.name === name)?.offset;
    expect(at(GRAPHICS_LAYOUT, 'replayTimeMultiplier')).toBe(244);
    expect(at(GRAPHICS_LAYOUT, 'iDeltaLapTime')).toBe(1360);
    expect(at(GRAPHICS_LAYOUT, 'isValidLap')).toBe(1408);
    expect(at(GRAPHICS_LAYOUT, 'missingMandatoryPits')).toBe(1484);
    expect(at(STATIC_LAYOUT, 'sectorCount')).toBe(400);
    expect(at(STATIC_LAYOUT, 'wetTyresName')).toBe(754);
    expect(at(PHYSICS_LAYOUT, 'localVelocity')).toBe(568);
    expect(at(PHYSICS_LAYOUT, 'slipAngle')).toBe(656);
  });
});

describe('ACC frames', () => {
  it('round-trip numbers and UTF-16 strings', () => {
    const frame = decodeAccFrame(
      encodeAccFrame(1234.5, { packetId: 9, gas: 0.75, gear: 4, accG: [0.1, 1, -0.5] }, { completedLaps: 3, tyreCompound: 'wet_compound', iCurrentTime: 61_234 }),
    );
    expect(frame?.kind).toBe('frame');
    if (frame?.kind !== 'frame') return;
    expect(frame.clock).toBe(1234.5);
    expect(frame.physics.packetId).toBe(9);
    expect(frame.physics.gas).toBeCloseTo(0.75);
    expect(frame.physics.accG[2]).toBeCloseTo(-0.5);
    expect(frame.graphics.tyreCompound).toBe('wet_compound');
    expect(frame.graphics.iCurrentTime).toBe(61_234);

    const info = decodeAccFrame(encodeAccStatic(0, { carModel: 'ferrari_296_gt3', track: 'Spa', smVersion: '1.9' }));
    expect(info?.kind === 'static' && info.info.carModel).toBe('ferrari_296_gt3');
  });

  it('reads pages shorter than the layout, as older ACC versions write them', () => {
    const full = encodeAccFrame(0, { packetId: 1 }, { completedLaps: 2, gapBehind: 999 });
    const view = new DataView(full.buffer);
    // Cut the graphics page off after isValidLap.
    const graphicsLength = 1412;
    view.setUint16(14, graphicsLength, true);
    const short = full.slice(0, FRAME_HEADER_BYTES + PAGE_SIZE.physics + graphicsLength);
    const frame = decodeAccFrame(short);
    expect(frame?.kind === 'frame' && frame.graphics.completedLaps).toBe(2);
    expect(frame?.kind === 'frame' && frame.graphics.gapBehind).toBe(0);
  });

  it('turns down anything that is not a frame', () => {
    expect(decodeAccFrame(new Uint8Array(1367))).toBeNull();
    expect(decodeAccFrame(new TextEncoder().encode('ACCX0123456789abcdef'))).toBeNull();
  });

  it('come out of the bridge’s stdout whole, however the bytes are split', () => {
    const frames = [encodeAccStatic(1, { track: 'monza' }), encodeAccFrame(2, { packetId: 1 }, {}), encodeAccFrame(3, { packetId: 2 }, {})];
    const stream = Buffer.concat(
      frames.map((f) => {
        const head = Buffer.alloc(4);
        head.writeUInt32LE(f.byteLength);
        return Buffer.concat([head, Buffer.from(f)]);
      }),
    );
    const reader = new FrameReader();
    const out: Uint8Array[] = [];
    for (let i = 0; i < stream.length; i += 777) out.push(...reader.push(stream.subarray(i, i + 777))!);
    expect(out.map(frameClock)).toEqual([1, 2, 3]);
    expect(new FrameReader().push(Buffer.from([1, 0, 0, 0]))).toBeNull();
  });
});

describe('ACC names', () => {
  it('turn ACC ids into the names people use', () => {
    expect(accTrackName('spa')).toBe('Spa-Francorchamps');
    expect(accTrackName('Monza')).toBe('Monza');
    expect(accTrackName('some_new_track')).toBe('Some New Track');
    expect(accCarName('ferrari_296_gt3')).toBe('Ferrari 296 GT3');
    expect(accCarName('mercedes_amg_gt3_evo')).toBe('Mercedes-AMG GT3 Evo');
    expect(accCarName('nissan_gt_r_gt3_2018')).toBe('Nissan GT-R GT3 2018');
    expect(accCarName('amr_v8_vantage_gt4')).toBe('Aston Martin V8 Vantage GT4');
    expect(accCarClass('alpine_a110_gt4')).toBe('GT4');
    expect(accCarClass('porsche_992_gt3_cup')).toBe('GTC');
    expect(accCarClass('bmw_m4_gt3')).toBe('GT3');
    expect(accTrackLength('monza')).toBe(5793);
    expect(accTrackLength('nowhere')).toBeNull();
  });
});

/** A demo session through the AMS2 path or the ACC path, for comparing the two. */
function drive(game: 'ams2' | 'acc', laps: number, options: AccTranscoderOptions = {}, mangle?: (frame: Uint8Array) => Uint8Array | null) {
  const hub = new TelemetryHub();
  const store = new SessionStore(tempDir());
  const analysis = new AnalysisService(store);
  const manager = new SessionManager(hub, store, analysis, 'udp');
  const transcoder = new AccTranscoder((frame) => {
    const out = mangle ? mangle(frame) : frame;
    if (out) hub.ingest(out, 1_000_000 + frameClock(out));
  }, options);
  const demo = new DemoSimulator((bytes) => (game === 'acc' ? transcoder.push(bytes) : hub.ingest(bytes)), { seed: 11 });
  demo.runLaps(laps);
  demo.runFor(2);
  return { hub, store, manager, analysis, demo, session: manager.session! };
}

const correlation = (a: number[], b: number[]) => {
  const n = Math.min(a.length, b.length);
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < n; i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb);
};

describe('demo driven as ACC → laps → coaching', () => {
  const ams2 = drive('ams2', 6);
  const acc = drive('acc', 6, { flipAxes: true, splineLength: true });

  it('records every lap with the lap time ACC reported', () => {
    const laps = acc.session.laps;
    expect(laps).toHaveLength(6);
    expect(laps[0].kind).toBe('out');
    expect(laps.slice(1).every((l) => l.kind === 'flying')).toBe(true);
    laps.forEach((lap, i) => expect(lap.lapTime!).toBeCloseTo(acc.demo.completedLaps[i].lapTime, 2));
  });

  it('names the game, track and car (ACC names the player’s car)', () => {
    expect(acc.session.game).toBe('acc');
    expect(ams2.session.game).toBe('ams2');
    expect(acc.session.track.location).toBe('Coachwood Park');
    expect(acc.session.car).toBe('Demo GT3');
    expect(acc.session.carSource).toBe('game');
    expect(acc.session.carClass).toBe('GT3');
    expect(acc.session.sessionType).toBe('practice');
  });

  it('measures a circuit it doesn’t know to within a couple of per cent', () => {
    // ACC leaves the track length empty; the demo track isn't in the table, so it's measured.
    const measured = drive('acc', 3);
    const real = measured.demo.track.length;
    expect(Math.abs(measured.session.track.length - real) / real).toBeLessThan(0.02);
    // Measuring takes part of the out lap; every lap after it is recorded in full.
    expect(measured.session.laps.slice(1).map((l) => l.kind)).toEqual(['flying', 'flying']);
  });

  it('marks the lap ACC invalidated, and splits sectors that add up', () => {
    expect(acc.session.laps[5].valid).toBe(false);
    expect(acc.session.laps[4].valid).toBe(true);
    const lap = acc.session.laps[3];
    expect(lap.sectors.every((s) => s !== null && s > 10)).toBe(true);
    expect(lap.sectors.reduce((sum, s) => sum! + s!, 0)!).toBeCloseTo(lap.lapTime!, 2);
  });

  it('learns ACC’s axis signs and ends up with the same conventions as AMS2', () => {
    const a = acc.store.loadLap(acc.session.id, 3)!.trace;
    const b = ams2.store.loadLap(ams2.session.id, 3)!.trace;
    for (const channel of ['steering', 'yawRate', 'latG', 'lonG', 'vLon'] as const) {
      expect(correlation(a[channel], b[channel]), channel).toBeGreaterThan(0.95);
    }
  });

  it('coaches the same corners as it does from AMS2', () => {
    const fromAcc = acc.analysis.insights(acc.session.id)!;
    const fromAms2 = ams2.analysis.insights(ams2.session.id)!;
    expect(Math.abs(fromAcc.corners.length - fromAms2.corners.length)).toBeLessThanOrEqual(1);
    expect(fromAcc.insights.bestLap?.time).toBeCloseTo(fromAms2.insights.bestLap!.time, 1);
  });

  it('works out suspension velocity from travel, since ACC doesn’t send it', () => {
    const trace = acc.store.loadLap(acc.session.id, 3)!.trace;
    expect(trace.damperFL.some((v) => Math.abs(v) > 0.01)).toBe(true);
    expect(trace.rideFL.every((v) => v === 0)).toBe(true);
  });
});

describe('ACC at the line', () => {
  it('keeps laps whole when the lap clock resets before the lap count goes up', () => {
    // Hold each lap count back by six frames after the lap clock resets, as ACC sometimes does.
    let heldLaps: number | null = null;
    let holdFor = 0;
    let lastLaps = 0;
    const late = (frame: Uint8Array) => {
      const decoded = decodeAccFrame(frame);
      if (decoded?.kind !== 'frame') return frame;
      const g = decoded.graphics;
      if (g.completedLaps > lastLaps) {
        heldLaps = lastLaps;
        holdFor = 6;
      }
      lastLaps = g.completedLaps;
      if (holdFor-- > 0 && heldLaps !== null) {
        return encodeAccFrame(decoded.clock, decoded.physics as AccPhysics, { ...(decoded.graphics as AccGraphics), completedLaps: heldLaps });
      }
      return frame;
    };
    const { session, demo } = drive('acc', 5, { splineLength: true }, late);
    expect(session.laps.map((l: LapSummary) => l.kind)).toEqual(['out', 'flying', 'flying', 'flying', 'flying']);
    session.laps.forEach((lap, i) => expect(lap.lapTime!).toBeCloseTo(demo.completedLaps[i].lapTime, 2));
    // With the spline length given, distances are the demo's own.
    expect(session.track.length).toBeCloseTo(demo.track.length, 1);
  }, 30_000);
});

describe('switching between games', () => {
  it('follows whichever game is being driven, starting a session for each', () => {
    const hub = new TelemetryHub();
    const store = new SessionStore(tempDir());
    const manager = new SessionManager(hub, store, new AnalysisService(store), 'udp');
    const sessions: SessionMeta[] = [];
    manager.onSession((s) => {
      if (!sessions.includes(s)) sessions.push(s);
    });
    const changes: string[] = [];
    hub.onGameChange((game, previous) => changes.push(`${previous}→${game}`));

    // AMS2 for two laps.
    let now = 1_000_000;
    let tick = 0;
    const ams2 = new DemoSimulator((bytes) => hub.ingest(bytes, now + tick++ * 8), { seed: 3 });
    ams2.runLaps(2);
    expect(hub.game).toBe('ams2');
    now += tick * 8;

    // ACC starts while AMS2 is still running, but sits in its menus: AMS2 keeps the dashboard.
    hub.ingest(encodeAccStatic(0, { track: 'monza', carModel: 'bmw_m4_gt3' }), now);
    hub.ingest(encodeAccFrame(0, { packetId: 1 }, { status: 0 }), now + 1);
    ams2.runFor(1);
    expect(hub.game).toBe('ams2');
    expect(hub.presence(now + 2)).toEqual({ ams2: 'session', acc: 'menus' });

    // AMS2 quits; ACC goes on track.
    now += tick * 8 + GAME_QUIET_MS + 1000;
    const acc = new AccTranscoder((frame) => hub.ingest(frame, now + frameClock(frame)), { splineLength: true });
    new DemoSimulator((bytes) => acc.push(bytes), { seed: 4 }).runLaps(2);
    expect(changes).toEqual(['null→ams2', 'ams2→acc']);
    expect(hub.game).toBe('acc');
    expect(sessions.map((s) => s.game)).toEqual(['ams2', 'acc']);
    expect(sessions[1].laps.length).toBeGreaterThanOrEqual(1);
    // The AMS2 session kept its laps.
    expect(store.get(sessions[0].id)?.laps.length).toBe(2);
  });

  it('ignores original Assetto Corsa, which uses the same shared-memory names', () => {
    const hub = new TelemetryHub();
    hub.ingest(encodeAccStatic(0, { smVersion: '1.7', track: 'monza' }));
    let ticks = 0;
    hub.onTick(() => ticks++);
    hub.ingest(encodeAccFrame(16, { packetId: 1, speedKmh: 100 }, { status: 2 }));
    hub.ingest(encodeAccFrame(32, { packetId: 2, speedKmh: 100 }, { status: 2 }));
    expect(ticks).toBe(0);
    expect(hub.presence().acc).toBe('menus');
  });

  it('hands the dashboard to a game being driven when the other is only paused', () => {
    const hub = new TelemetryHub();
    const start = 2_000_000;
    // ACC paused in a session.
    hub.ingest(encodeAccStatic(0, { track: 'monza' }), start);
    for (let i = 0; i < 10; i++) hub.ingest(encodeAccFrame(i * 500, { packetId: i }, { status: 3 }), start + i * 500);
    expect(hub.game).toBe('acc');
    // AMS2 starts being driven while ACC stays paused (and keeps sending).
    let now = start + 5000;
    const demo = new DemoSimulator((bytes) => {
      now += 2;
      hub.ingest(bytes, now);
      if (now % 500 < 2) hub.ingest(encodeAccFrame(now, { packetId: now }, { status: 3 }), now);
    }, { seed: 2 });
    demo.runFor(2);
    expect(hub.game).toBe('ams2');
  });
});

describe('ACC recordings', () => {
  it('are saved as .accrec, and replays tell the games apart by extension', async () => {
    const dir = tempDir();
    const recordings = new RecordingManager({
      dir,
      settingsFile: join(dir, 'settings.json'),
      appVersion: 'test',
      priming: () => [encodeAccStatic(0, { track: 'monza' })],
      context: () => ({ game: 'acc', track: 'Monza', car: 'BMW M4 GT3', sessionId: null }),
    });
    const status = recordings.start();
    expect(status.name).toMatch(/_monza\.accrec$/);
    const info = await recordings.stop();
    expect(info?.game).toBe('acc');
    expect(recordingGame('x.ams2rec')).toBe('ams2');
  });
});
