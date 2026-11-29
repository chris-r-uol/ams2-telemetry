/**
 * Which game the dashboard is reading. The app listens for Automobilista 2 and
 * Assetto Corsa Competizione at once and follows whichever is being driven, so
 * these show what each game is doing and say so when the dashboard moves over.
 */
import { useEffect, useRef, useState } from 'react';
import { GAME_NAMES } from '../../shared/format.ts';
import type { GameId, GamePresence } from '../../shared/model/types.ts';
import { useLive } from '../lib/live.ts';

const PRESENCE_LABELS: Record<GamePresence, string> = {
  absent: 'Not detected',
  menus: 'In the menus',
  session: 'In a session',
};

function PresenceBadge({ presence, active }: { presence: GamePresence; active: boolean }) {
  const tone = presence === 'session' ? 'badge-good' : presence === 'menus' ? 'badge-accent' : '';
  return (
    <span className={`badge ${tone}`}>
      <span aria-hidden="true">{presence === 'absent' ? '○' : '●'}</span> {PRESENCE_LABELS[presence]}
      {active && presence !== 'absent' ? ' · on the dashboard' : ''}
    </span>
  );
}

/** Both games, what each is doing, and how to set each one up. For the waiting screen. */
export function GameSetup() {
  const games = useLive((s) => s.status?.games ?? null);
  const active = useLive((s) => s.status?.game ?? null);
  const accUnavailable = useLive((s) => s.status?.accUnavailable ?? null);

  return (
    <div className="game-setup">
      <section className="game-setup-game" aria-labelledby="setup-ams2">
        <div className="game-setup-head">
          <h3 id="setup-ams2">{GAME_NAMES.ams2.full}</h3>
          {games && <PresenceBadge presence={games.ams2} active={active === 'ams2'} />}
        </div>
        <ol className="steps">
          <li>
            In AMS2 open <strong>Options → System</strong>.
          </li>
          <li>
            Set <strong>UDP Frequency</strong> to <strong>1</strong> (fastest).
          </li>
          <li>
            Set <strong>UDP Protocol Version</strong> to <strong>Project CARS 2</strong>.
          </li>
          <li>Drive. This page updates automatically.</li>
        </ol>
      </section>
      <section className="game-setup-game" aria-labelledby="setup-acc">
        <div className="game-setup-head">
          <h3 id="setup-acc">{GAME_NAMES.acc.full}</h3>
          {games && !accUnavailable && <PresenceBadge presence={games.acc} active={active === 'acc'} />}
        </div>
        {accUnavailable ? (
          <p className="muted">{accUnavailable}</p>
        ) : (
          <ol className="steps">
            <li>Nothing to turn on: ACC shares its telemetry with apps on the same PC.</li>
            <li>Run this dashboard on the PC you race on.</li>
            <li>Load a session and drive. This page switches to ACC by itself.</li>
          </ol>
        )}
      </section>
    </div>
  );
}

/**
 * A short notice when a different game takes over, so a page that suddenly
 * empties out (a new session, a new track) explains itself.
 */
export function GameSwitchNotice() {
  const game = useLive((s) => s.frame?.game ?? null);
  const previous = useRef<GameId | null>(null);
  const [notice, setNotice] = useState<GameId | null>(null);

  useEffect(() => {
    const before = previous.current;
    previous.current = game;
    if (!game || !before || before === game) return;
    setNotice(game);
    const timer = setTimeout(() => setNotice(null), 10_000);
    return () => clearTimeout(timer);
  }, [game]);

  return (
    <div className="game-switch-region" role="status" aria-live="polite">
      {notice && (
        <div className="game-switch">
          <span>
            <strong>Now reading {GAME_NAMES[notice].full}.</strong> A new session starts when you're on track; laps
            you finished before the switch are saved.
          </span>
          <button type="button" className="btn btn-small" onClick={() => setNotice(null)}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
