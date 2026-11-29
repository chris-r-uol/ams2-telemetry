/**
 * Sessions on disk, one folder per session:
 *
 *   data/sessions/<id>/session.json      summary + lap list (human readable)
 *   data/sessions/<id>/lap-007.json.gz   full telemetry trace for lap 7
 *
 * While a replay plays from the dashboard, new sessions go to a scratch folder
 * instead: they can be browsed like any other until the replay stops, then
 * they're thrown away, so replaying never saves a session twice.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { sessionGame } from '../shared/format.ts';
import type { GameId, LapSummary, LapTrace, SessionMeta, StoredLap, TrackInfo, TraceChannel } from '../shared/model/types.ts';

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const DECIMALS: Record<TraceChannel, number> = {
  t: 3,
  d: 2,
  speed: 2,
  throttle: 3,
  brake: 3,
  steering: 3,
  gear: 0,
  rpm: 0,
  x: 2,
  z: 2,
  latG: 3,
  lonG: 3,
  off: 0,
  steerIn: 3,
  yawRate: 4,
  vLat: 3,
  vLon: 2,
  vertG: 3,
  pitch: 5,
  roll: 5,
  travelFL: 5,
  travelFR: 5,
  travelRL: 5,
  travelRR: 5,
  damperFL: 4,
  damperFR: 4,
  damperRL: 4,
  damperRR: 4,
  rideFL: 4,
  rideFR: 4,
  rideRL: 4,
  rideRR: 4,
  wheelFL: 2,
  wheelFR: 2,
  wheelRL: 2,
  wheelRR: 2,
  grounded: 0,
  kerb: 0,
  throttleIn: 3,
};

const lapFile = (lap: number) => `lap-${String(lap).padStart(3, '0')}.json.gz`;

function roundTrace(trace: LapTrace): LapTrace {
  const out = {} as LapTrace;
  for (const channel of Object.keys(trace) as TraceChannel[]) {
    const factor = 10 ** (DECIMALS[channel] ?? 3);
    out[channel] = trace[channel].map((v) => Math.round(v * factor) / factor);
  }
  return out;
}

function writeAtomic(file: string, data: string | Uint8Array): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, data);
  try {
    renameSync(temp, file);
  } catch {
    // Some Windows setups (antivirus, indexers) briefly lock files; fall back to a direct write.
    writeFileSync(file, data);
    rmSync(temp, { force: true });
  }
}

export interface Preferences {
  /** The car you last picked, assumed for new sessions where the game doesn't name it. */
  lastCar?: string;
}

interface Scratch {
  dir: string;
  sessions: Map<string, SessionMeta>;
  /** Saved sessions left out of all-time bests, such as the one being replayed. */
  hidden: Set<string>;
}

export class SessionStore {
  readonly root: string;
  private readonly sessions = new Map<string, SessionMeta>();
  private prefs: Preferences | null = null;
  private scratch: Scratch | null = null;

  constructor(root: string) {
    this.root = root;
    mkdirSync(this.sessionsDir, { recursive: true });
    this.loadIndex();
  }

  private get sessionsDir(): string {
    return join(this.root, 'sessions');
  }

  private loadIndex(): void {
    for (const entry of readdirSync(this.sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
      const file = join(this.sessionsDir, entry.name, 'session.json');
      if (!existsSync(file)) continue;
      try {
        const meta = JSON.parse(readFileSync(file, 'utf8')) as SessionMeta;
        this.sessions.set(meta.id, meta);
      } catch (error) {
        console.warn(`Skipping unreadable session ${entry.name}:`, (error as Error).message);
      }
    }
  }

  private get preferencesFile(): string {
    return join(this.root, 'preferences.json');
  }

  get preferences(): Preferences {
    if (!this.prefs) {
      try {
        this.prefs = existsSync(this.preferencesFile)
          ? (JSON.parse(readFileSync(this.preferencesFile, 'utf8')) as Preferences)
          : {};
      } catch {
        this.prefs = {};
      }
    }
    return this.prefs;
  }

  savePreferences(changes: Preferences): void {
    this.prefs = { ...this.preferences, ...changes };
    writeAtomic(this.preferencesFile, JSON.stringify(this.prefs, null, 2));
  }

  /** Keep new sessions in a throwaway folder until `endScratch`. `hide` leaves saved sessions out of all-time bests meanwhile. */
  beginScratch(hide: string[] = []): void {
    this.endScratch();
    this.scratch = {
      dir: mkdtempSync(join(tmpdir(), 'ams2-coach-replay-')),
      sessions: new Map(),
      hidden: new Set(hide),
    };
  }

  /** Throw away the scratch sessions. Returns their ids. */
  endScratch(): string[] {
    const scratch = this.scratch;
    if (!scratch) return [];
    this.scratch = null;
    rmSync(scratch.dir, { recursive: true, force: true });
    return [...scratch.sessions.keys()];
  }

  isScratch(id: string): boolean {
    return this.scratch?.sessions.has(id) ?? false;
  }

  /** Where a session's files live. Sessions not saved before a replay started belong to the replay. */
  private dirFor(id: string): { dir: string; scratch: boolean } {
    const scratch = this.scratch;
    if (scratch && (scratch.sessions.has(id) || !this.sessions.has(id))) return { dir: join(scratch.dir, id), scratch: true };
    return { dir: join(this.sessionsDir, id), scratch: false };
  }

  list(): SessionMeta[] {
    return [...this.sessions.values(), ...(this.scratch?.sessions.values() ?? [])].sort(
      (a, b) => b.startedAt - a.startedAt,
    );
  }

  get(id: string): SessionMeta | null {
    if (!ID_PATTERN.test(id)) return null;
    return this.scratch?.sessions.get(id) ?? this.sessions.get(id) ?? null;
  }

  saveSession(meta: SessionMeta): void {
    const { dir, scratch } = this.dirFor(meta.id);
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, 'session.json'), JSON.stringify(meta, null, 2));
    (scratch ? this.scratch!.sessions : this.sessions).set(meta.id, structuredClone(meta));
  }

  saveLap(lap: StoredLap): void {
    const { dir } = this.dirFor(lap.sessionId);
    mkdirSync(dir, { recursive: true });
    const payload: StoredLap = { ...lap, trace: roundTrace(lap.trace) };
    writeAtomic(join(dir, lapFile(lap.summary.lap)), gzipSync(JSON.stringify(payload)));
  }

  loadLap(sessionId: string, lap: number): StoredLap | null {
    if (!ID_PATTERN.test(sessionId)) return null;
    const file = join(this.dirFor(sessionId).dir, lapFile(lap));
    if (!existsSync(file)) return null;
    return JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')) as StoredLap;
  }

  delete(id: string): void {
    if (!ID_PATTERN.test(id)) return;
    rmSync(this.dirFor(id).dir, { recursive: true, force: true });
    this.sessions.delete(id);
    this.scratch?.sessions.delete(id);
  }

  /** Fastest valid flying lap stored for this track layout and car. */
  /** Your best valid flying lap on this track in this car, from any session. Each game's tracks are its own. */
  bestLap(
    track: TrackInfo,
    car: string,
    excludeSessionId?: string,
    game?: GameId,
  ): { session: SessionMeta; summary: LapSummary } | null {
    let best: { session: SessionMeta; summary: LapSummary } | null = null;
    for (const session of this.sessions.values()) {
      if (session.id === excludeSessionId || this.scratch?.hidden.has(session.id)) continue;
      if (game && sessionGame(session) !== game) continue;
      if (session.track.location !== track.location || session.track.variation !== track.variation) continue;
      if (car && session.car !== car) continue;
      for (const summary of session.laps) {
        if (!summary.valid || summary.kind !== 'flying' || summary.lapTime === null) continue;
        if (!best || summary.lapTime < best.summary.lapTime!) best = { session, summary };
      }
    }
    return best;
  }
}
