/**
 * Trail braking as "string theory": pedal against steering through the corner
 * you just drove. A string from the wheel to the brake pulls the brake off as the
 * lock goes on; one to the throttle lets it down as the lock comes off. The dashed
 * diagonal is that string. Your best run through the corner is drawn underneath.
 *
 * This run is marked in the dashboard's usual colours where the pedal asked more of
 * the tyres than they had: yellow where a wheel locked on the way in, blue where the
 * car understeered and red where it oversteered on the way out. Each is also said in
 * words, since colour alone isn't enough.
 *
 * The full size is read at a glance while driving, so it stays visual: a coloured chip
 * over each plot, two rulers placing where the brake came off and where you went flat
 * out against your best run, and one thing to try. The numbers and the explanation
 * fold away underneath.
 */
import { useId, useRef } from 'react';
import { balanceMarks, lockUpMarks, markedStretches, stringTheory, type StringMark, type StringPoint } from '../../shared/analysis/string-theory.ts';
import { lockUpMoments } from '../../shared/format.ts';
import { useLive } from '../lib/live.ts';
import {
  coachingAction,
  entryChips,
  exitChips,
  facts,
  markLines,
  rulerArrow,
  rulerSpecs,
  wheelsBetween,
  type Chip,
  type Facts,
  type MarkLine,
  type RulerId,
  type RulerSpec,
} from '../lib/trail-braking.ts';
import { fitsHeight, useElementSize } from '../lib/useElementSize.ts';
import { EVENT_ICONS, LiveCard, Ruler, type CardSize } from './parts.tsx';

const CHIP_CLASS: Record<Chip['tone'], string> = {
  'lock-up': 'badge badge-warning',
  understeer: 'badge badge-understeer',
  oversteer: 'badge badge-oversteer',
  neutral: 'badge',
  unknown: 'badge st-chip-unknown',
};

const SWATCH: Record<StringMark, string> = {
  'lock-up': 'swatch-lock',
  understeer: 'swatch-understeer',
  oversteer: 'swatch-oversteer',
};

function MarkList({ lines }: { lines: MarkLine[] }) {
  const shown = lines.slice(0, 2);
  if (shown.length === 0) return null;
  return (
    <ul className="st-marks">
      {shown.map((line, i) => (
        <li key={i}>
          <span className={`swatch ${SWATCH[line.mark]}`} aria-hidden="true" />
          <span>{line.short}</span>
        </li>
      ))}
    </ul>
  );
}

/** `pointed`: the ruler the action is about, which gets an arrow from this run towards your best. */
function Rulers({ rulers, pointed }: { rulers: RulerSpec[]; pointed: RulerId | null }) {
  return (
    <div className="rulers">
      {rulers.map((r) => (
        <Ruler
          key={r.id}
          name={r.name}
          value={r.value}
          you={r.you}
          best={r.best}
          youShort={r.youShort}
          bestShort={r.bestShort}
          ends={r.ends}
          label={r.label}
          arrow={rulerArrow(r, pointed)}
        />
      ))}
    </div>
  );
}

export function TrailBrakingCard({ size }: { size: CardSize }) {
  const report = useLive((s) => s.insights?.lastCorner ?? null);
  const lockChecks = useLive((s) => s.insights?.gripReady ?? false);
  const title = 'Trail braking';

  if (!report) {
    return (
      <LiveCard title={title} size={size}>
        <p className="muted">Shows how the brake and throttle traded off against the steering through each corner you drive.</p>
      </LiveCard>
    );
  }

  const p = report.profile;
  const run = stringTheory(p.steering ?? [], p.brake ?? [], p.throttle ?? []);
  const hasBest = (p.bestSteering ?? []).some((v) => v !== null) && (p.bestBrake ?? []).some((v) => v !== null);
  const best = hasBest ? stringTheory(p.bestSteering, p.bestBrake ?? [], p.bestThrottle ?? []) : null;
  if (!run) {
    return (
      <LiveCard title={title} size={size} meta={report.corner}>
        <p className="muted">Hardly any steering through {report.corner}, so there's nothing to trade off.</p>
      </LiveCard>
    );
  }

  const entry = run.entry?.points ?? [];
  const exit = run.exit?.points ?? [];
  const lockUps = lockUpMoments(report.events ?? []);
  const entryMarks = lockUpMarks(entry, p.from, p.step, lockUps);
  const exitMarks = balanceMarks(exit, p.balance ?? []);
  const lines = markLines(entry, entryMarks, exit, exitMarks, lockUps, p.from, p.step);
  const hasBalance = (p.balance ?? []).some((v) => v !== null);
  // Lock-ups are labelled with their wheels on the plot, so the marks don't rely on colour there either.
  const lockLabels = markedStretches(entryMarks).map((s) => {
    const at = (pt: StringPoint) => p.from + pt.index * p.step;
    const wheels = wheelsBetween(lockUps, at(entry[s.first]), at(entry[s.last]), p.step);
    return { point: entry[s.first], text: `${EVENT_ICONS['lock-up']} ${wheels.join('+')}`.trim() };
  });
  const describe = (mark: (m: StringMark) => boolean) =>
    lines
      .filter((l) => mark(l.mark))
      .map((l) => ` ${l.text}.`)
      .join('');

  const bestLabel = report.bestLap !== null ? `Best run, lap ${report.bestLap}` : 'Best run';
  const you = facts(run);
  const them = facts(best);
  const full = size === 'full';
  const plots = (plotSize: number, fit = false) => (
    <div className="st-plots">
      <StringPlot
        phase="entry"
        run={entry}
        best={best?.entry?.points ?? []}
        marks={entryMarks}
        labels={lockLabels}
        full={full}
        chips={full ? entryChips(lines, entry.length > 0, lockChecks) : []}
        marksText={describe((m) => m === 'lock-up')}
        maxSize={plotSize}
        fit={fit}
        corner={report.corner}
      />
      <StringPlot
        phase="exit"
        run={exit}
        best={best?.exit?.points ?? []}
        marks={exitMarks}
        labels={[]}
        full={full}
        chips={full ? exitChips(lines, exitMarks, hasBalance) : []}
        marksText={describe((m) => m !== 'lock-up')}
        maxSize={plotSize}
        fit={fit}
        corner={report.corner}
      />
    </div>
  );
  const legend = (
    <p className="cp-legend">
      <span className="legend-item">
        <span className="key key-own" aria-hidden="true" />
        This run
      </span>
      {best && (
        <span className="legend-item">
          <span className="key key-reference" aria-hidden="true" />
          {bestLabel}
        </span>
      )}
      <span className="legend-item">
        <span className="key st-key-string" aria-hidden="true" />
        The string
      </span>
    </p>
  );

  if (size === 'glance') {
    return (
      <LiveCard title={title} size={size} meta={report.corner} className="st-card">
        {plots(220, true)}
        {legend}
        <MarkList lines={lines} />
        <dl className="st-facts">
          <div>
            <dt>Brake off</dt>
            <dd>
              {you.brakeOff}
              {best && <span className="muted"> · best {them.brakeOff.toLowerCase()}</span>}
            </dd>
          </div>
          <div>
            <dt>Flat out</dt>
            <dd>
              {you.flatOut}
              {best && <span className="muted"> · best {them.flatOut.toLowerCase()}</span>}
            </dd>
          </div>
        </dl>
      </LiveCard>
    );
  }

  const rows: [string, keyof Facts][] = [
    ['Brake fully off', 'brakeOff'],
    ['Most brake with half the lock on', 'heavy'],
    ['Flat out', 'flatOut'],
    ['Most throttle at 80%+ lock', 'atLock'],
  ];
  const action = coachingAction(lines, run, best);
  return (
    <LiveCard title={title} size={size} meta={`${report.corner} · lap ${report.lap}`} className="st-card st-full">
      <div className="full-split">
        {plots(320, true)}
        <div className="full-side">
          {action && <p className={`card-action is-${action.mark ?? 'neutral'}`}>{action.text}</p>}
          <Rulers rulers={rulerSpecs(run, best, bestLabel)} pointed={action?.ruler ?? null} />
          <details className="card-more">
            <summary>Numbers, and how to read this</summary>
            <table className="pc-table">
              <caption className="visually-hidden">Brake and throttle against steering through {report.corner}</caption>
              <thead>
                <tr>
                  <td />
                  <th scope="col">You</th>
                  {best && <th scope="col">{bestLabel}</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map(([label, key]) => (
                  <tr key={key}>
                    <th scope="row">{label}</th>
                    <td className="tabular">{you[key]}</td>
                    {best && <td className="tabular">{them[key]}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted cl-hint">
              Imagine a string from the steering wheel to the brake pedal: as the lock goes on, it pulls the brake off,
              so the tyres are never asked to brake hard and turn hard at once. On the way out a second string lets the
              throttle down as the lock comes off. Tracing the dashed diagonal is trail braking done well. Yellow marks a
              wheel locking, blue the car understeering and red it oversteering: where the pedal asked for more grip
              than the tyres had left. The rulers put this run (small dot) against your best run (large grey dot) on the
              same lock scale as the plots; when the tip is about one of them, an arrow shows which way to move.
            </p>
          </details>
        </div>
      </div>
      {legend}
    </LiveCard>
  );
}

/**
 * Pedal against steering for one half of the corner. In: brake against lock going on (left to right).
 * Out: throttle against lock coming off, so the axis runs from full lock on the left to none on the right.
 */
function StringPlot({
  phase,
  run,
  best,
  marks,
  labels,
  full,
  chips,
  marksText,
  maxSize,
  fit,
  corner,
}: {
  phase: 'entry' | 'exit';
  run: StringPoint[];
  best: StringPoint[];
  /** For each point of `run`: a lock-up, understeer or oversteer to colour, or nothing. */
  marks: (StringMark | null)[];
  /** Text drawn by a marked point, such as the wheels that locked. */
  labels: { point: StringPoint; text: string }[];
  /** At full size: a short title, with chips. */
  full: boolean;
  /** What happened in this half of the corner, by the title. */
  chips: Chip[];
  /** The marks in words, for screen readers. */
  marksText: string;
  maxSize: number;
  /** Shrink to the height the card has left, in a Live grid cell. */
  fit: boolean;
  corner: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { width, height } = useElementSize(ref);
  const arrowId = `st-arrow-${phase}-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const pad = { left: 34, right: 10, top: 10, bottom: 34 };
  const tallest = fit && fitsHeight(ref.current) ? Math.max(100, height - pad.top - pad.bottom) : Infinity;
  const plot = Math.max(0, Math.min(maxSize, width - pad.left - pad.right, tallest));
  const entry = phase === 'entry';
  const x = (steer: number) => pad.left + (entry ? steer : 1 - steer) * plot;
  const y = (pedal: number) => pad.top + (1 - pedal) * plot;
  const path = (points: StringPoint[]) =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(p.steer).toFixed(1)},${y(p.pedal).toFixed(1)}`).join('');
  // The string: full pedal with no lock, none at full lock.
  const string = entry ? `M${x(0)},${y(1)}L${x(1)},${y(0)}` : `M${x(1)},${y(0)}L${x(0)},${y(1)}`;
  const pedal = entry ? 'Brake' : 'Throttle';
  const label =
    (entry
      ? `Brake against steering into ${corner}, from the first touch of the brake to the most lock.`
      : `Throttle against steering out of ${corner}, from the most lock until flat out with the wheel straight.`) + marksText;

  return (
    <figure className="st-plot">
      <figcaption className="st-plot-title">
        {/* At full size a chip sits beside the title, so it stays short: the axes say the rest. */}
        <span>{full ? (entry ? 'In: brake' : 'Out: throttle') : entry ? 'In: brake as the lock goes on' : 'Out: throttle as the lock comes off'}</span>
        {chips.map((chip) => (
          <span key={chip.text} className={CHIP_CLASS[chip.tone]} title={chip.title}>
            {chip.tone === 'lock-up' ? `${EVENT_ICONS['lock-up']} ${chip.text}` : chip.text}
          </span>
        ))}
      </figcaption>
      <div ref={ref}>
        {plot > 40 && (
          <svg width={plot + pad.left + pad.right} height={plot + pad.top + pad.bottom} role="img" aria-label={label}>
            <defs>
              <marker id={arrowId} viewBox="0 0 10 10" refX="6" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M0,0 L10,5 L0,10 z" className="gc-arrow" />
              </marker>
            </defs>
            <rect className="st-frame" x={pad.left} y={pad.top} width={plot} height={plot} />
            {[0.5].map((v) => (
              <g key={v}>
                <line className="cp-grid" x1={pad.left} x2={pad.left + plot} y1={y(v)} y2={y(v)} />
                <line className="cp-grid" x1={x(v)} x2={x(v)} y1={pad.top} y2={pad.top + plot} />
              </g>
            ))}
            <path className="st-string" d={string} />
            {best.length > 1 && <path className="gc-best" d={path(best)} />}
            {/* Each marked stretch runs from the point before it, so even one sample draws as a stroke. */}
            {markedStretches(marks).map((s) => {
              const points = run.slice(Math.max(0, s.first - 1), s.last + 1);
              return points.length > 1 ? (
                <path key={s.first} className={`st-mark is-${s.mark}`} d={path(points)} />
              ) : (
                <circle key={s.first} className={`st-mark-dot is-${s.mark}`} cx={x(points[0].steer)} cy={y(points[0].pedal)} r={4.5} />
              );
            })}
            {run.length > 1 && <path className="gc-own" d={path(run)} markerEnd={`url(#${arrowId})`} />}
            {plot >= 150 &&
              labels.map((l) => {
                const lx = x(l.point.steer);
                return (
                  <text
                    key={l.point.index}
                    className="st-mark-label"
                    x={lx}
                    y={Math.max(pad.top + 10, y(l.point.pedal) - 9)}
                    textAnchor={lx > pad.left + plot - 30 ? 'end' : 'start'}
                  >
                    {l.text}
                  </text>
                );
              })}
            <text className="cp-axis" x={pad.left - 6} y={y(1)} textAnchor="end" dominantBaseline="middle">
              100%
            </text>
            <text className="cp-axis" x={pad.left - 6} y={y(0)} textAnchor="end" dominantBaseline="middle">
              0
            </text>
            <text
              className="cp-axis"
              x={pad.left - 22}
              y={pad.top + plot / 2}
              textAnchor="middle"
              transform={`rotate(-90 ${pad.left - 22} ${pad.top + plot / 2})`}
            >
              {pedal}
            </text>
            <text className="cp-axis" x={pad.left} y={pad.top + plot + 14} textAnchor="start">
              {entry ? 'No lock' : 'Most lock'}
            </text>
            <text className="cp-axis" x={pad.left + plot} y={pad.top + plot + 14} textAnchor="end">
              {entry ? 'Most lock' : 'No lock'}
            </text>
            <text className="cp-axis" x={pad.left + plot / 2} y={pad.top + plot + 28} textAnchor="middle">
              Steering
            </text>
          </svg>
        )}
      </div>
    </figure>
  );
}
