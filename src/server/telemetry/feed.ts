/**
 * What every game's decoder provides to the hub: the packets it owns, the ticks
 * and official lap times it produces, and the session context it has learned.
 *
 * Each game sends telemetry its own way (AMS2 broadcasts UDP packets; ACC fills
 * shared memory, which a small bridge forwards as frames), but both end up as the
 * same `Tick`s, so laps, coaching and analysis never need to know which game it was.
 */
import type { GameId } from '../../shared/model/types.ts';
import type { SessionContext, Tick } from './hub.ts';

export interface FeedEvents {
  tick(tick: Tick): void;
  /** The game reported a new "last lap time" for the player's car, seconds. */
  officialLapTime(lapTime: number): void;
}

export interface GameFeed {
  readonly game: GameId;
  readonly context: SessionContext;
  /**
   * In a session (on track, paused or in the garage) rather than in the menus.
   * A game in a session takes over the dashboard from one sitting in its menus.
   */
  readonly inSession: boolean;
  /** On track and not paused. A game being driven takes over from one that's paused. */
  readonly driving: boolean;
  /** This packet belongs to this game. */
  accepts(bytes: Uint8Array): boolean;
  /** Returns the packet kind for the diagnostics counts, or null if it couldn't be decoded. */
  ingest(bytes: Uint8Array, at: number, events: FeedEvents): string | null;
  /** The latest slow-changing packets, so a recording started mid-session stands alone. */
  primingPackets(): Uint8Array[];
  reset(): void;
}

export function emptyContext(): SessionContext {
  return {
    track: null,
    car: '',
    carClass: '',
    vehicles: [],
    driver: '',
    gameState: 'playing',
    sessionState: 'invalid',
    ambientC: 0,
    trackC: 0,
    rain: 0,
    numParticipants: 0,
  };
}
