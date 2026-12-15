/**
 * The session report: what each lap now keeps about the race around it, how pit stops
 * and breaks are found from the lap list, and the page built from a whole session.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnalysisService } from '../src/server/analysis-service.ts';
import { DemoSimulator } from '../src/server/demo/simulator.ts';
import { createRequestHandler, type HttpDeps } from '../src/server/http.ts';
import { lapTicks, niceTicks } from '../src/server/report/charts.ts';
import { bestSectorTimes, findBreaks, findPitStops, reportData } from '../src/server/report/data.ts';
import { renderReport } from '../src/server/report/render.ts';
import { SessionManager } from '../src/server/session-manager.ts';
import { SessionStore } from '../src/server/storage.ts';
import { TelemetryHub, type Tick } from '../src/server/telemetry/hub.ts';
import { LapBuilder } from '../src/server/telemetry/lap-builder.ts';
import { DEFAULT_UNITS } from '../src/shared/format.ts';
import type { LapContext, LapKind, LapSummary } from '../src/shared/model/types.ts';

const tick = (lap: number, lapTime: number, extra: Partial<Tick> = {}) =>
  ({
    at: 0,
    lap,
    lapTime,
    lapDistance: Math.min(3999, lapTime * 40),
    sector: 1,
    lapInvalidated: false,
    pitMode: 'none',
    position: 3,
    gapAhead: 1.2,
    gapBehind: 0.8,
    flag: 'none',
    speed: 40,
    fuelLitres: 30,
    offWheels: 0,
    tyreTempC: [90, 90, 90, 90],
    tyrePressureKPa: [180, 180, 180, 180],
    tyreWear: [0.1, 0.1, 0.1, 0.1],
    suspensionTravel: [0, 0, 0, 0],
    damperVelocity: [0, 0, 0, 0],
    rideHeight: [0, 0, 0, 0],
    wheelRps: [0, 0, 0, 0],
    ...extra,
  }) as unknown as Tick;

/** Drive one lap tick by tick, then cross the line, and return the finished lap's context. */
function drive(at: (t: number) => Partial<Tick>, length = 100): LapContext | undefined {
  const builder = new LapBuilder();
  builder.trackLength = 4000;
  builder.conditions = { airC: 18, trackC: 24, rain: 0, cars: 20 };
  for (let t = 0; t < length; t += 0.25) builder.push(tick(5, t, at(t)));
  let done = null;
  for (let t = 0; t < 2 && !done; t += 0.25) done = builder.push(tick(6, t));
  return done?.summary.context;
}

describe('what a lap keeps about the race around it', () => {
  it('times a stop, and sees the fuel and the tyres go in', () => {
    const context = drive((t) => {
      if (t >= 20 && t < 25) return { flag: 'yellow' };
      if (t < 60 || t >= 95) return {};
      const lane = t < 65 ? 'drivingIntoPits' : t < 90 ? 'inPit' : 'drivingOutOfPits';
      return {
        pitMode: lane,
        speed: lane === 'inPit' ? 0 : 15,
        fuelLitres: 30 + Math.max(0, Math.min(1, (t - 70) / 10)) * 20,
        tyreTempC: t >= 75 ? [60, 60, 60, 60] : [90, 90, 90, 90],
        flag: t >= 92 ? 'blue' : 'none',
      };
    })!;
    expect(context.pitLane).toBeCloseTo(35, 5);
    expect(context.pitStationary).toBeCloseTo(25, 5);
    expect(context.fuelAdded).toBeCloseTo(20, 5);
    expect(context.tyresChanged).toBe(4);
    expect(context.flags).toEqual(['yellow', 'blue']);
    expect(context).toMatchObject({ position: 3, cars: 20, gapAhead: 1.2, gapBehind: 0.8, airC: 18, trackC: 24 });
  });

  it("doesn't count leaving the pit box at the start of a session as a stop", () => {
    const context = drive((t) => (t < 10 ? { pitMode: 'inPit', speed: 0 } : t < 15 ? { pitMode: 'drivingOutOfPits', speed: 15 } : {}))!;
    expect(context.pitLane).toBe(0);
    expect(context.pitStationary).toBe(0);
  });

  it("doesn't count driving out of the pits without having come in", () => {
    // As after the garage, or the demo putting the car back in the pit lane for a new stint.
    const context = drive((t) => (t >= 40 && t < 50 ? { pitMode: 'drivingOutOfPits', speed: 15 } : {}))!;
    expect(context.pitLane).toBe(0);
  });

  it('is empty of stops on a lap that stays on the circuit', () => {
    const context = drive(() => ({}))!;
    expect(context).toMatchObject({ pitLane: 0, fuelAdded: 0, tyresChanged: 0, flags: [] });
  });
});

function lap(n: number, kind: LapKind = 'flying', lapTime: number | null = 100, context?: Partial<LapContext>): LapSummary {
  return {
    lap: n,
    lapTime,
    sectors: [30, 30, 40],
    valid: true,
    kind,
    startedAt: n * 100_000,
    topSpeed: 60,
    fuelUsed: null,
    tyreTempAvg: [80, 80, 80, 80],
    tyrePressureAvg: [170, 170, 170, 170],
    tyreWear: [0, 0, 0, 0],
    offTrackCount: 0,
    sampleCount: 100,
    context: context && {
      position: 1,
      cars: 10,
      gapAhead: null,
      gapBehind: 2,
      airC: 20,
      trackC: 25,
      rain: 0,
      fuel: 50,
      pitLane: 0,
      pitStationary: 0,
      fuelAdded: 0,
      tyresChanged: 0,
      flags: [],
      ...context,
    },
  };
}

describe('pit stops and breaks from the lap list', () => {
  it('puts a stop that crosses the line back together', () => {
    const laps = [
      lap(1, 'flying', 100, {}),
      lap(2, 'in', 110, { pitLane: 40 }),
      lap(3, 'in', 150, { pitLane: 34, pitStationary: 37.5, fuelAdded: 20, tyresChanged: 4, position: 2 }),
      lap(4, 'flying', 100, {}),
    ];
    const [stop, ...rest] = findPitStops(laps);
    expect(rest).toHaveLength(0);
    expect(stop).toMatchObject({ inLap: 2, outLap: 3, lane: 74, stationary: 37.5, fuelAdded: 20, tyresChanged: 4, positionOut: 2 });
    expect(stop.timeLost).toBeCloseTo(60, 5);
  });

  it('takes the lap after a stop inside one lap as its out lap', () => {
    const laps = [lap(1, 'flying', 100, {}), lap(2, 'in', 130, { pitLane: 30, pitStationary: 20 }), lap(3, 'flying', 105, {})];
    // Against two typical laps: the median clean lap is 102.5 s.
    expect(findPitStops(laps)).toMatchObject([{ inLap: 2, outLap: 3, lane: 30, timeLost: 30 }]);
  });

  it('finds stops on laps saved before stops were timed, from the in laps', () => {
    const laps = [lap(1), lap(2), lap(3, 'in', 110), lap(4, 'in', 150), lap(5), lap(6, 'in', 110)];
    // The last in lap ends the session: nothing came after it.
    expect(findPitStops(laps)).toMatchObject([{ inLap: 3, outLap: 4, lane: null, stationary: null }]);
  });

  it('marks a break where the session stopped and carried on later', () => {
    const laps = [lap(1), lap(2), { ...lap(3), startedAt: 2 * 100_000 + 100_000 + 3_600_000 }];
    expect(findBreaks(laps)).toEqual([{ index: 2, resumedAt: laps[2].startedAt, length: 3_600_000 }]);
  });

  it("leaves the pit lane out of the best sectors", () => {
    const laps = [
      { ...lap(1), sectors: [30, 30, 40] as LapSummary['sectors'] },
      { ...lap(2, 'in'), sectors: [29, 30, 20] as LapSummary['sectors'] },
      { ...lap(3, 'out'), sectors: [10, 29.5, 40] as LapSummary['sectors'] },
    ];
    const stops = findPitStops([...laps, lap(4)]);
    expect(bestSectorTimes(laps, stops)).toEqual([29, 29.5, 40]);
  });

  it('labels an axis with round numbers that cover the data when asked', () => {
    expect(niceTicks(0, 10, 5)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceTicks(52, 287, 5, true)).toEqual([50, 100, 150, 200, 250, 300]);
    expect(niceTicks(-0.2, 2.13, 4, true)).toEqual([-1, 0, 1, 2, 3]);
  });

  it('labels whole laps, first and last included, however many there are', () => {
    for (let n = 1; n <= 300; n++) {
      const ticks = lapTicks(new Array(n).fill(0));
      expect(ticks[0]).toBe(0);
      expect(ticks[ticks.length - 1]).toBe(n - 1);
      expect(ticks.every((i) => Number.isInteger(i) && i >= 0 && i < n)).toBe(true);
      expect(ticks.length).toBeLessThanOrEqual(13);
    }
  });
});

describe('the report of a demo session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ams2-coach-report-'));
  const hub = new TelemetryHub();
  const store = new SessionStore(dir);
  const analysis = new AnalysisService(store);
  const manager = new SessionManager(hub, store, analysis, 'demo');
  const demo = new DemoSimulator((bytes) => hub.ingest(bytes), { seed: 11 });
  demo.runLaps(8);
  demo.runFor(2);
  const id = manager.session!.id;
  manager.setStintNote(id, 0, '<img src=x onerror=alert(1)> softer rear bar');

  let server: Server;
  let base = '';
  beforeAll(async () => {
    server = createServer(createRequestHandler({ store, analysis, staticDir: dir } as unknown as HttpDeps));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('saves the weather and the running order with every lap', () => {
    const laps = manager.session!.laps;
    expect(laps.every((l) => l.context)).toBe(true);
    expect(laps[laps.length - 1].context).toMatchObject({ position: 1, airC: 21, trackC: 29 });
  });

  it('builds every part there is something to show for', () => {
    const data = reportData(analysis, id)!;
    expect(data.weather).toBe(true);
    // One car on its own isn't a race.
    expect(data.race).toBe(false);
    const html = renderReport(data, { units: DEFAULT_UNITS, mirror: false, locale: 'en-GB' });
    for (const part of ['Lap by lap', 'How it went', 'Stints', 'Your best lap', 'Where an average lap loses time', 'Tyres', 'Every lap']) {
      expect(html).toContain(part);
    }
    expect(html).not.toMatch(/NaN|undefined|Infinity/);
  });

  it('keeps your own words as text', () => {
    const html = renderReport(reportData(analysis, id)!, { units: DEFAULT_UNITS, mirror: false });
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; softer rear bar');
    expect(html).not.toContain('<img src=x');
  });

  it('is served as a page of its own, in your units', async () => {
    const res = await fetch(`${base}/api/sessions/${id}/report?speed=mph&temperature=f&pressure=bar&lang=en-GB`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain('mph');
    expect(html).toContain('bar</span>');
    expect(html).toContain('<html lang="en-GB">');
    expect((await fetch(`${base}/api/sessions/nope/report`)).status).toBe(404);
  });
});
