/**
 * Slip angle through the corner you just drove, over your best run: how far the
 * car pointed away from where it was going. The dashed line is how sideways this
 * car usually gets at the limit. Above it the car is sliding, which scrubs speed;
 * well under it all the way through, there may be grip left.
 */
import { useRef } from 'react';
import { summariseSlip, type SlipSummary } from '../../shared/analysis/slip.ts';
import { describeSlip, slipPhaseWords } from '../../shared/format.ts';
import type { CornerProfile } from '../../shared/model/types.ts';
import { useLive } from '../lib/live.ts';
import { fitsHeight, useElementSize } from '../lib/useElementSize.ts';
import { LiveCard, roundMetres, type CardSize } from './parts.tsx';

type Series = (number | null)[];

const degrees = (v: number | null | undefined) => (v === null || v === undefined ? '–' : `${v.toFixed(1)}°`);

/** Chart heights: full size, glance size, and the range a glance card in a Live grid cell fits it to. */
const CHART_HEIGHT = { full: 200, glance: 170, least: 110, most: 340 } as const;
/** The scale never shrinks below this, so a calm corner doesn't look like a wild one, degrees. */
const LEAST_SCALE = 6;
/** A spin would flatten everything else: the scale stops here and the trace runs along the top, degrees. */
const MOST_SCALE = 20;

function where(summary: SlipSummary | null, apex: number): string {
  if (!summary) return '–';
  const from = Math.abs(summary.peakAt - apex);
  const words = slipPhaseWords(summary.phase);
  return from < 5 ? `${words}, at the apex` : `${words}, ${roundMetres(from)} ${summary.peakAt < apex ? 'before' : 'after'} the apex`;
}

export function CornerSlipCard({ size }: { size: CardSize }) {
  const report = useLive((s) => s.insights?.lastCorner ?? null);
  const title = 'Last corner slip angle';

  if (!report) {
    return (
      <LiveCard title={title} size={size}>
        <p className="muted">Shows how sideways the car got through each corner as soon as you've driven it.</p>
      </LiveCard>
    );
  }

  const p = report.profile;
  // Reports sent before slip angle was measured have none.
  const slip = p.slip ?? [];
  const bestSlip = p.bestSlip ?? [];
  const limit = report.slipLimit ?? null;
  const run = summariseSlip(slip, p.from, p.step, p.apex, limit);
  if (!run) {
    return (
      <LiveCard title={title} size={size} meta={report.corner}>
        <p className="muted">Slip angle shows once a full lap has been driven.</p>
      </LiveCard>
    );
  }

  const best = summariseSlip(bestSlip, p.from, p.step, p.apex, limit);
  const bestLabel = report.bestLap !== null ? `Best run, lap ${report.bestLap}` : 'Best run';
  const note = describeSlip(run, best, limit);
  const chart = <SlipChart profile={p} slip={slip} bestSlip={bestSlip} run={run} limit={limit} bestLabel={best ? bestLabel : null} corner={report.corner} note={note} size={size} />;

  if (size === 'glance') {
    // Read at a glance from the driving seat: the trace, and one short note.
    return (
      <LiveCard title={title} size={size} meta={report.corner} className="sl-card">
        {chart}
        <p className="pc-note">{note}</p>
      </LiveCard>
    );
  }

  const rows: [string, string, string][] = [
    ['Most sideways', degrees(run.peak), degrees(best?.peak)],
    ['Where', where(run, p.apex), where(best, p.apex)],
    ['Past the usual limit', limit === null ? '–' : `${Math.round(run.beyond)} m`, limit === null || !best ? '–' : `${Math.round(best.beyond)} m`],
  ];
  return (
    <LiveCard title={title} size={size} meta={`${report.corner} · lap ${report.lap}`}>
      <div className="cl-split">
        {chart}
        <div className="cl-side">
          <table className="pc-table">
            <caption className="visually-hidden">Slip angle through {report.corner}, against your best run</caption>
            <thead>
              <tr>
                <td />
                <th scope="col">You</th>
                {best && <th scope="col">{bestLabel.replace('Best run', 'Best')}</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map(([label, you, them]) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td className="tabular">{you}</td>
                  {best && <td className="tabular">{them}</td>}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="pc-note">{note}</p>
          <p className="muted cl-hint">
            Slip angle is how far the car points away from where it's going. A few degrees is the tyres working.
            {limit !== null && ` This car usually reaches about ${degrees(limit)} at the limit: well past that it's sliding and scrubbing speed, and well under it all the way through, there may be grip left.`}
          </p>
        </div>
      </div>
    </LiveCard>
  );
}

/** Slip angle along the corner, this run over your best run, with the car's usual limit and the peak marked. */
function SlipChart({
  profile,
  slip,
  bestSlip,
  run,
  limit,
  bestLabel,
  corner,
  note,
  size,
}: {
  profile: CornerProfile;
  slip: Series;
  bestSlip: Series;
  run: SlipSummary;
  limit: number | null;
  /** Null when there's no best run to draw. */
  bestLabel: string | null;
  corner: string;
  note: string;
  size: CardSize;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { width, height: boxHeight } = useElementSize(ref);
  const fit = size === 'glance' && fitsHeight(ref.current);
  const height = fit ? Math.max(CHART_HEIGHT.least, Math.min(CHART_HEIGHT.most, boxHeight)) : CHART_HEIGHT[size];
  const n = slip.length;
  const pad = { left: 40, right: 10, top: 18, bottom: 18 };
  const plotW = Math.max(10, width - pad.left - pad.right);
  const plotH = Math.max(10, height - pad.top - pad.bottom);
  const highest = Math.max(run.peak, limit ?? 0, ...bestSlip.filter((v): v is number => v !== null));
  const top = Math.min(MOST_SCALE, Math.max(LEAST_SCALE, Math.ceil(highest + 1)));
  const x = (i: number) => pad.left + (n > 1 ? (i / (n - 1)) * plotW : 0);
  const xAt = (d: number) => x((d - profile.from) / profile.step);
  const y = (v: number) => pad.top + (1 - Math.min(top, Math.max(0, v)) / top) * plotH;
  const line = (series: Series) => {
    let path = '';
    let pen = false;
    series.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      path += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return path;
  };
  // The part of this run above the usual limit, filled down to it.
  const beyond =
    limit === null
      ? ''
      : `M${x(0).toFixed(1)},${y(limit).toFixed(1)}` +
        slip.map((v, i) => `L${x(i).toFixed(1)},${y(Math.max(limit, v ?? 0)).toFixed(1)}`).join('') +
        `L${x(n - 1).toFixed(1)},${y(limit).toFixed(1)}Z`;
  const inPlot = (px: number) => px >= pad.left && px <= pad.left + plotW;
  const peakX = xAt(run.peakAt);
  // Keep the peak's label inside the plot, and to the side of the dot it names.
  const labelLeft = peakX > pad.left + plotW - 56;
  const ticks = [0, top / 2, top];

  return (
    <figure className="corner-profile">
      <div ref={ref} style={fit ? { position: 'relative', minHeight: CHART_HEIGHT.least } : undefined}>
        {width > 0 && n > 2 && (
          <svg
            width={width}
            height={height}
            role="img"
            aria-label={`Slip angle through ${corner}. ${note}`}
            // Out of the flow when fitting, so the chart's own height never stops the card from shrinking it.
            style={fit ? { position: 'absolute', top: 0, left: 0 } : undefined}
          >
            {ticks.map((v) => (
              <g key={v}>
                <line className="cp-grid" x1={pad.left} x2={pad.left + plotW} y1={y(v)} y2={y(v)} />
                <text className="cp-axis" x={pad.left - 8} y={y(v)} textAnchor="end" dominantBaseline="middle">
                  {Number.isInteger(v) ? v : v.toFixed(1)}°
                </text>
              </g>
            ))}
            {limit !== null && (
              <>
                <path className="sl-beyond" d={beyond} />
                <line className="sl-limit" x1={pad.left} x2={pad.left + plotW} y1={y(limit)} y2={y(limit)} />
              </>
            )}
            {bestLabel && <path className="cp-best" d={line(bestSlip)} />}
            <path className="cp-own" d={line(slip)} />
            <g className="sl-peak">
              <circle cx={peakX} cy={y(run.peak)} r={4} />
              <text x={peakX + (labelLeft ? -8 : 8)} y={Math.max(12, y(run.peak) - 6)} textAnchor={labelLeft ? 'end' : 'start'}>
                {degrees(run.peak)}
              </text>
            </g>
            {inPlot(xAt(profile.apex)) && (
              <text className="cp-axis" x={xAt(profile.apex)} y={height - 2} textAnchor="middle">
                Apex
              </text>
            )}
          </svg>
        )}
      </div>
      <figcaption className="cp-legend">
        <span className="legend-item">
          <span className="key key-own" aria-hidden="true" />
          This run
        </span>
        {bestLabel && (
          <span className="legend-item">
            <span className="key key-reference" aria-hidden="true" />
            {bestLabel}
          </span>
        )}
        {limit !== null && (
          <span className="legend-item">
            <span className="key sl-key-limit" aria-hidden="true" />
            Usual limit, {degrees(limit)}
            <span className="swatch swatch-lock" aria-hidden="true" />
            past it
          </span>
        )}
      </figcaption>
    </figure>
  );
}
