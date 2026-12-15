/**
 * Takes raw packets from every game, works out which game is being driven, and
 * passes that game's ticks and session context on to the rest of the app.
 *
 * Each game has its own feed (see feed.ts). Every feed sees all of its game's
 * packets, so it always knows the current track and car; only the active game's
 * ticks and lap times go any further. The active game changes when another game
 * starts a session while the current one sits in its menus or goes quiet.
 */
import type {
  FlagColour,
  GameState,
  PitMode,
  RaceState,
  SessionState,
} from '../../shared/protocol/constants.ts';
import type { GameId, GamePresence, Quad, TrackInfo } from '../../shared/model/types.ts';
import { AccFeed } from './acc-feed.ts';
import { Ams2Feed } from './ams2-feed.ts';
import { emptyContext, type FeedEvents, type GameFeed } from './feed.ts';

export { toTick } from './ams2-feed.ts';

/** One merged telemetry + timing sample for the viewed car, in app units. */
export interface Tick {
  at: number;
  viewedIndex: number;
  lap: number;
  lapTime: number;
  /** Whole metres, as sent by the game. */
  lapDistance: number;
  sector: number;
  lapInvalidated: boolean;
  pitMode: PitMode;
  raceState: RaceState;
  position: number;
  /** Gap to the car ahead and the car behind in the running order, seconds. Null when there's none or the game doesn't say. */
  gapAhead: number | null;
  gapBehind: number | null;
  flag: FlagColour;
  speed: number;
  throttle: number;
  brake: number;
  clutch: number;
  steering: number;
  gear: number;
  numGears: number;
  rpm: number;
  maxRpm: number;
  x: number;
  y: number;
  z: number;
  latG: number;
  lonG: number;
  offWheels: number;
  /** Bit per wheel (FL=1, FR=2, RL=4, RR=8) on a kerb or the painted edge. */
  kerbMask: number;
  steeringInput: number;
  /** The throttle pedal itself, 0..1: `throttle` also includes the game's own blips on downshifts and cuts on upshifts. */
  throttleInput: number;
  yawRate: number;
  vLat: number;
  vLon: number;
  vertG: number;
  pitch: number;
  roll: number;
  suspensionTravel: Quad;
  damperVelocity: Quad;
  rideHeight: Quad;
  wheelRps: Quad;
  /** Bit n set when wheel n (FL, FR, RL, RR) is touching the ground. */
  groundedMask: number;
  fuelLitres: number;
  fuelCapacity: number;
  tyreTempC: Quad;
  tyrePressureKPa: Quad;
  tyreWear: Quad;
  brakeTempC: Quad;
  compound: string;
}

export interface SessionContext {
  track: TrackInfo | null;
  car: string;
  carClass: string;
  /** Every car the game has named. AMS2 doesn't say which one is the player's. */
  vehicles: string[];
  driver: string;
  gameState: GameState;
  sessionState: SessionState;
  ambientC: number;
  trackC: number;
  rain: number;
  numParticipants: number;
}

/** A game that has sent nothing (or nothing from a session) for this long gives way to one that has, ms. */
export const GAME_QUIET_MS = 3000;

interface Activity {
  seenAt: number | null;
  sessionAt: number | null;
  drivingAt: number | null;
}

type GameChangeListener = (game: GameId, previous: GameId | null) => void;

export class TelemetryHub {
  readonly packetCounts: Record<string, number> = {};
  /** Last packet from the active game. */
  lastPacketAt: number | null = null;

  private readonly feeds: readonly GameFeed[];
  private active: GameFeed | null = null;
  private readonly activity = new Map<GameId, Activity>();
  private readonly idle = emptyContext();
  private readonly tickListeners = new Set<(tick: Tick) => void>();
  private readonly lapTimeListeners = new Set<(lapTime: number) => void>();
  private readonly gameListeners = new Set<GameChangeListener>();
  private rateCount = 0;
  private rateWindowStart = 0;
  private rate = 0;
  private readonly forward: FeedEvents = {
    tick: (tick) => {
      for (const listener of this.tickListeners) listener(tick);
    },
    officialLapTime: (time) => {
      for (const listener of this.lapTimeListeners) listener(time);
    },
  };
  /** Events from a game that isn't active, kept until it's known whether this packet brings it in. */
  private readonly held: ({ tick: Tick } | { lapTime: number })[] = [];
  private readonly hold: FeedEvents = {
    tick: (tick) => this.held.push({ tick }),
    officialLapTime: (lapTime) => this.held.push({ lapTime }),
  };

  constructor(feeds: readonly GameFeed[] = [new Ams2Feed(), new AccFeed()]) {
    // ACC frames are recognised by their header; anything else is tried as AMS2.
    this.feeds = [...feeds].sort((a, b) => Number(a.game === 'ams2') - Number(b.game === 'ams2'));
    for (const feed of feeds) this.activity.set(feed.game, { seenAt: null, sessionAt: null, drivingAt: null });
  }

  /** The game feeding the app now, or null before any game has been heard. */
  get game(): GameId | null {
    return this.active?.game ?? null;
  }

  /** Track, car, game state and weather for the active game. */
  get context(): SessionContext {
    return this.active?.context ?? this.idle;
  }

  onTick(listener: (tick: Tick) => void): () => void {
    this.tickListeners.add(listener);
    return () => this.tickListeners.delete(listener);
  }

  /** Fires when the game reports a new "last lap time" for the viewed car. */
  onOfficialLapTime(listener: (lapTime: number) => void): () => void {
    this.lapTimeListeners.add(listener);
    return () => this.lapTimeListeners.delete(listener);
  }

  /** Fires when a different game takes over the dashboard. */
  onGameChange(listener: GameChangeListener): () => void {
    this.gameListeners.add(listener);
    return () => this.gameListeners.delete(listener);
  }

  /** Forget everything learned from the packets so far, before a different feed takes over. */
  reset(): void {
    for (const feed of this.feeds) feed.reset();
    for (const activity of this.activity.values()) Object.assign(activity, { seenAt: null, sessionAt: null, drivingAt: null });
    this.active = null;
    this.lastPacketAt = null;
  }

  /** The active game's track, names and state as last received, so a recording started now stands alone. */
  primingPackets(): Uint8Array[] {
    return this.active?.primingPackets() ?? [];
  }

  get packetsPerSecond(): number {
    return this.lastPacketAt !== null && Date.now() - this.lastPacketAt < 2000 ? this.rate : 0;
  }

  /** What each game is doing: silent, in its menus, or in a session. */
  presence(now = Date.now()): Record<GameId, GamePresence> {
    const out = { ams2: 'absent', acc: 'absent' } as Record<GameId, GamePresence>;
    for (const [game, a] of this.activity) {
      if (a.sessionAt !== null && now - a.sessionAt < GAME_QUIET_MS) out[game] = 'session';
      else if (a.seenAt !== null && now - a.seenAt < GAME_QUIET_MS) out[game] = 'menus';
    }
    return out;
  }

  /** Returns true if the packet came from the game feeding the app (so it belongs in a recording). */
  ingest(bytes: Uint8Array, at: number = Date.now()): boolean {
    const feed = this.feeds.find((f) => f.accepts(bytes));
    if (!feed) {
      this.count('unrecognised');
      return false;
    }
    this.held.length = 0;
    const kind = feed.ingest(bytes, at, feed === this.active ? this.forward : this.hold);
    if (kind === null) {
      this.count('unrecognised');
      return false;
    }
    this.count(feed.game === 'ams2' ? kind : `${feed.game} ${kind}`);
    const switched = this.noteActivity(feed, at);
    if (feed !== this.active) return false;
    this.trackRate(at);
    this.lastPacketAt = at;
    // The packet that brought a game in counts: its tick is the first of the new game's session.
    if (switched) {
      for (const event of this.held) {
        if ('tick' in event) this.forward.tick(event.tick);
        else this.forward.officialLapTime(event.lapTime);
      }
    }
    this.held.length = 0;
    return true;
  }

  /** Records that `feed` was heard, and hands it the dashboard if it should have it. True if it just took over. */
  private noteActivity(feed: GameFeed, at: number): boolean {
    const mine = this.activity.get(feed.game)!;
    mine.seenAt = at;
    if (feed.inSession) mine.sessionAt = at;
    if (feed.driving) mine.drivingAt = at;
    const current = this.active;
    if (current === feed) return false;
    if (current) {
      // The game on the dashboard keeps it unless it has gone quiet, or this one is doing
      // more: in a session while it sits in its menus, or driving while it's paused.
      const theirs = this.activity.get(current.game)!;
      const stale = (when: number | null) => when === null || at - when > GAME_QUIET_MS;
      const takeOver =
        stale(theirs.seenAt) || (feed.inSession && stale(theirs.sessionAt)) || (feed.driving && stale(theirs.drivingAt));
      if (!takeOver) return false;
    }
    this.active = feed;
    this.lastPacketAt = null;
    for (const listener of this.gameListeners) listener(feed.game, current?.game ?? null);
    return true;
  }

  private count(kind: string): void {
    this.packetCounts[kind] = (this.packetCounts[kind] ?? 0) + 1;
  }

  private trackRate(at: number): void {
    this.rateCount++;
    const elapsed = at - this.rateWindowStart;
    if (elapsed >= 1000) {
      this.rate = Math.round((this.rateCount * 1000) / elapsed);
      this.rateCount = 0;
      this.rateWindowStart = at;
    }
  }
}
