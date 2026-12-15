/**
 * A session report as one self-contained HTML page: the dashboard serves it, and the
 * browser prints it to an A4 PDF ("Save as PDF" in the print dialog). On screen it
 * reads as the printed pages.
 *
 * Every section is built from what the session saved. A part with nothing to show
 * (no clean laps, no pit stops, laps saved before positions were kept) is left out.
 */
import {
  describeHabit,
  describeTip,
  formatLapTime,
  GAME_NAMES,
  pressureIn,
  pressureLabel,
  SESSION_LABELS,
  sessionGame,
  speedIn,
  speedLabel,
  temperatureIn,
  type Units,
} from '../../shared/format.ts';
import type { LapSummary } from '../../shared/model/types.ts';
import type { FlagColour } from '../../shared/protocol/constants.ts';
import {
  COLOURS as C,
  conditionsChart,
  cornerLossChart,
  deltaChart,
  esc,
  gapChart,
  lapDelta,
  lapTimeChart,
  leadAt,
  positionChart,
  speedChart,
  stintPaceChart,
  trackMap,
  tyreGrid,
  wheelChart,
} from './charts.ts';
import { isClean, type ReportData } from './data.ts';

export interface ReportOptions {
  units: Units;
  /** Flip the track map left to right, as the dashboard does when you've said it looks mirrored. */
  mirror: boolean;
  /** The reader's language, for dates and times. The server's own when not given. */
  locale?: string;
}

const FLAG_NAMES: Partial<Record<FlagColour, string>> = {
  green: 'green',
  blue: 'blue',
  whiteSlowCar: 'white',
  whiteFinalLap: 'white',
  red: 'red',
  yellow: 'yellow',
  doubleYellow: 'double yellow',
  blackAndWhite: 'black and white',
  blackOrangeCircle: 'black and orange',
  black: 'black',
  chequered: 'chequered',
};

const f1 = (v: number) => v.toFixed(1);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const lapTime = (s: number | null | undefined) => (s === null || s === undefined ? '–' : formatLapTime(s));
const signed = (v: number, digits = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;

/** The reader's language, set for one `renderReport` call: rendering never waits, so calls can't overlap. */
let locale: string | undefined;

function dateRange(from: number, to: number): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).formatRange(from, to);
}

const clock = (at: number) => new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(at);
const dayMonth = (at: number) => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(at);
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

function sessionName(data: ReportData): string {
  const t = data.session.track;
  return [t.location, t.variation].filter(Boolean).join(' ') || 'Unknown track';
}

/** The file name the browser suggests when saving the PDF. */
export function reportTitle(data: ReportData): string {
  const date = new Date(data.session.startedAt);
  const ymd = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return `${ymd} ${sessionName(data)} ${SESSION_LABELS[data.session.sessionType].toLowerCase()} report`;
}

// ---------- what the numbers say ----------

interface Tile {
  label: string;
  value: string;
  note: string;
}

interface Summary {
  hero: string;
  tiles: Tile[];
  story: string[];
}

function summarise(data: ReportData, options: ReportOptions): Summary {
  const { laps, clean, insights, stops, breaks, stints } = data;
  const units = options.units;
  const best = insights?.bestLap ?? null;
  const ideal = insights?.idealLapTime ?? null;
  const consistency = insights?.consistency ?? null;
  const last = laps[laps.length - 1];
  const tiles: Tile[] = [];
  const story: string[] = [];
  let hero = '';

  const withPosition = laps.filter((l) => (l.context?.position ?? 0) > 0);
  if (data.race && withPosition.length) {
    const finish = withPosition[withPosition.length - 1].context!;
    const first = withPosition[0];
    const cars = Math.max(...withPosition.map((l) => l.context!.cars));
    const led = withPosition.filter((l) => l.context!.position === 1).length;
    const flagged = (last.context?.flags ?? []).includes('chequered');
    const leads = withPosition.map((l) => ({ lap: l.lap, lead: leadAt(l) }));
    const margin = finish.position === 1 ? finish.gapBehind : finish.gapAhead;
    const marginWords =
      margin === null ? '' : finish.position === 1 ? `, ${f1(margin)} s clear` : `, ${f1(margin)} s behind P${finish.position - 1}`;
    if (flagged && finish.position === 1) {
      hero = `Won: P1 of ${cars}, leading ${led} of ${laps.length} laps${marginWords} at the flag.`;
    } else if (flagged) {
      hero = `Finished P${finish.position} of ${cars}${marginWords}.`;
    } else {
      hero = `P${finish.position} of ${cars} after ${plural(laps.length, 'lap')}${marginWords}.`;
    }
    tiles.push({ label: flagged ? 'Result' : 'Position', value: `P${finish.position}`, note: `of ${cars} cars, ${plural(laps.length, 'lap')}` });

    // The story of the race, lap by lap.
    const p1 = first.context!;
    const firstLead = leadAt(first);
    story.push(
      p1.position === 1
        ? `Led from lap ${first.lap}${firstLead !== null ? `, ${f1(firstLead)} s up` : ''}.`
        : `P${p1.position} at the end of lap ${first.lap}${p1.gapAhead !== null ? `, ${f1(p1.gapAhead)} s behind P${p1.position - 1}` : ''}.`,
    );
    const moved = finish.position - p1.position;
    if (moved !== 0 && withPosition.length > 1) {
      story.push(`${moved < 0 ? 'Gained' : 'Lost'} ${plural(Math.abs(moved), 'place')} from there to the ${flagged ? 'flag' : 'end'}.`);
    }
    // Spells out of the lead, for a race you led.
    if (led > 0) {
      const spells: { from: number; to: number }[] = [];
      for (const l of withPosition) {
        if (l.context!.position === 1) continue;
        const prev = spells[spells.length - 1];
        if (prev && prev.to === l.lap - 1) prev.to = l.lap;
        else spells.push({ from: l.lap, to: l.lap });
      }
      for (const spell of spells.filter((s) => s.from > first.lap).slice(0, 3)) {
        const stop = stops.find((s) => s.inLap >= spell.from - 2 && s.outLap <= spell.from + 1);
        const back = withPosition.find((l) => l.lap > spell.to);
        const behind = laps.find((l) => l.lap === spell.from)?.context;
        story.push(
          `${stop ? `The stop on lap ${stop.inLap} dropped you to` : `Lost the lead on lap ${spell.from}, down to`} P${behind?.position ?? 2}${
            behind?.gapAhead ? `, ${f1(behind.gapAhead)} s behind` : ''
          }.${back ? ` Back in front on lap ${back.lap}${leadAt(back) !== null ? `, ${f1(leadAt(back)!)} s clear` : ''}.` : ''}`,
        );
      }
      const known = leads.filter((l) => l.lead !== null && l.lead > 0);
      if (known.length) {
        const biggest = known.reduce((a, b) => (b.lead! > a.lead! ? b : a));
        tiles.push({ label: 'Laps led', value: `${led}/${laps.length}`, note: `biggest lead ${f1(biggest.lead!)} s, lap ${biggest.lap}` });
      } else {
        tiles.push({ label: 'Laps led', value: `${led}/${laps.length}`, note: led === laps.length ? 'every lap' : 'in the lead' });
      }
    } else {
      const gained = withPosition.map((l) => l.context!.position);
      tiles.push({ label: 'Best position', value: `P${Math.min(...gained)}`, note: `started lap ${first.lap} in P${p1.position}` });
    }
    if (margin !== null) {
      tiles.push({
        label: finish.position === 1 ? 'Winning margin' : 'Gap ahead',
        value: `${f1(margin)} s`,
        note: finish.position === 1 ? 'to second place' : `to P${finish.position - 1}`,
      });
    }
  } else {
    hero = best
      ? `Best lap ${formatLapTime(best.time)} on lap ${best.lap}${ideal !== null ? `, ${(best.time - ideal).toFixed(2)} s off your ideal lap` : ''}.`
      : `${plural(laps.length, 'lap')}, none of them a clean flying lap.`;
    tiles.push({ label: 'Laps', value: String(laps.length), note: `${clean.length} clean, in ${plural(stints.length, 'stint')}` });
  }

  if (best) {
    const stint = stints.find((s) => s.laps.includes(best.lap));
    tiles.push({
      label: 'Best lap',
      value: formatLapTime(best.time),
      note: `lap ${best.lap}${stint && stints.length > 1 ? `, stint ${stint.id}` : ''}`,
    });
  }
  if (ideal !== null) tiles.push({ label: 'Ideal lap', value: formatLapTime(ideal), note: 'your best run through every corner' });
  if (consistency) {
    tiles.push({
      label: 'Consistency',
      value: `±${consistency.stdDev.toFixed(2)} s`,
      note: `over ${consistency.laps} clean laps, average ${formatLapTime(consistency.meanTime)}`,
    });
  }
  if (stops.length) {
    const timed = stops.filter((s) => s.stationary !== null && s.stationary > 0);
    const note = timed.length
      ? `${f1(timed.reduce((a, s) => a + s.stationary!, 0) / timed.length)} s stood still on average`
      : `in on lap ${stops.map((s) => s.inLap).join(', ')}`;
    tiles.push({ label: 'Pit stops', value: String(stops.length), note });
  }
  const weathered = laps.filter((l) => l.context && (l.context.airC !== 0 || l.context.trackC !== 0));
  if (weathered.length) {
    const rain = Math.max(...weathered.map((l) => l.context!.rain));
    const air = weathered.map((l) => temperatureIn(l.context!.airC, units.temperature));
    const [a0, a1] = [air[0], air[air.length - 1]];
    tiles.push({
      label: 'Conditions',
      value: rain > 0.3 ? 'Wet' : rain > 0.02 ? 'Damp' : 'Dry',
      note: Math.abs(a1 - a0) >= 1 ? `air ${Math.round(a0)}° ${a1 < a0 ? 'falling' : 'rising'} to ${Math.round(a1)}°` : `air ${Math.round(a0)}°`,
    });
  }
  const top = Math.max(0, ...laps.map((l) => l.topSpeed));
  if (top > 0) tiles.push({ label: 'Top speed', value: `${Math.round(speedIn(top, units.speed))}`, note: speedLabel(units.speed) });
  const sectorSum = data.bestSectors.every((v) => v !== null) ? (data.bestSectors as number[]).reduce((a, v) => a + v, 0) : null;
  if (sectorSum !== null) tiles.push({ label: 'Best sectors', value: formatLapTime(sectorSum), note: 'your best three sectors together' });

  // The rest of the story: breaks, the pace through the session, the best lap.
  for (const br of breaks) {
    const before = laps[br.index - 1];
    story.push(
      sameDay(br.resumedAt, before.startedAt)
        ? `Stopped after lap ${before.lap} for ${plural(Math.round(br.length / 60000), 'minute')}.`
        : `Stopped after lap ${before.lap} and picked up again on ${dayMonth(br.resumedAt)} at ${clock(br.resumedAt)}.`,
    );
  }
  const paced = stints.filter((s) => s.typicalLap !== null);
  if (paced.length > 1) {
    const quickest = paced.reduce((a, b) => (b.typicalLap! < a.typicalLap! ? b : a));
    const slowest = paced.reduce((a, b) => (b.typicalLap! > a.typicalLap! ? b : a));
    if (quickest !== slowest) {
      story.push(
        `Stint ${quickest.id} was the quickest, typically ${formatLapTime(quickest.typicalLap)}, ${(slowest.typicalLap! - quickest.typicalLap!).toFixed(2)} s a lap faster than stint ${slowest.id}.`,
      );
    }
  }
  if (best) {
    story.push(
      `Best lap ${formatLapTime(best.time)} on lap ${best.lap}${
        ideal !== null ? `. Your best run through every corner adds up to ${formatLapTime(ideal)}, ${(best.time - ideal).toFixed(2)} s quicker` : ''
      }.`,
    );
  }
  return { hero, tiles: tiles.slice(0, 8), story };
}

// ---------- tables ----------

function stintTable(data: ReportData, units: Units): string {
  if (data.stints.length === 0) return '';
  const weather = data.weather;
  const rows = data.stints
    .map((s) => {
      const laps = data.laps.slice(s.first, s.last + 1);
      const range = s.laps.length > 1 ? `${s.laps[0]}–${s.laps[s.laps.length - 1]}` : String(s.laps[0]);
      const air = laps.filter((l) => l.context && (l.context.airC !== 0 || l.context.trackC !== 0));
      const airCell = weather
        ? `<td class="num">${
            air.length
              ? `${Math.round(temperatureIn(air[0].context!.airC, units.temperature))}→${Math.round(temperatureIn(air[air.length - 1].context!.airC, units.temperature))}°`
              : '–'
          }</td>`
        : '';
      if (!s.cleanLaps) {
        return `<tr><td>${s.id}</td><td>${range}</td><td colspan="4" class="muted">No clean laps</td>${airCell}</tr>`;
      }
      return `<tr><td>${s.id}</td><td>${range}</td><td class="num">${lapTime(s.bestLap?.time)} <span class="muted">(${s.bestLap?.lap})</span></td><td class="num">${lapTime(
        s.typicalLap,
      )}</td><td class="num">${s.spread === null ? '–' : `±${s.spread.toFixed(2)}`}</td><td class="num">${lapTime(s.idealLapTime)}</td>${airCell}</tr>`;
    })
    .join('');
  const notes = data.session.stintNotes ?? {};
  const noted = data.stints.filter((s) => notes[s.first]);
  return `<table><thead><tr><th>Stint</th><th>Laps</th><th class="num">Best (lap)</th><th class="num">Typical</th><th class="num">Spread</th><th class="num">Ideal</th>${
    weather ? '<th class="num">Air</th>' : ''
  }</tr></thead><tbody>${rows}</tbody></table>
  <p class="note">Typical is the median of the stint's pace laps, its clean laps within 5% of its best; spread is how far they ranged.${
    noted.length ? ` ${noted.map((s) => `Before stint ${s.id}: ${esc(notes[s.first])}.`).join(' ')}` : ''
  }</p>`;
}

function pitTable(data: ReportData): string {
  const { stops } = data;
  if (stops.length === 0) return '';
  const timed = stops.some((s) => s.lane !== null);
  const fuel = stops.some((s) => (s.fuelAdded ?? 0) > 0.5);
  const tyres = stops.some((s) => (s.tyresChanged ?? 0) > 0);
  const position = stops.some((s) => s.positionOut !== null);
  const head = [
    '<th>Stop</th><th>In lap</th><th>When</th>',
    timed ? '<th class="num">Pit lane</th><th class="num">Stood still</th>' : '',
    tyres ? '<th>Tyres</th>' : '',
    fuel ? '<th class="num">Fuel</th>' : '',
    '<th class="num">Time lost</th>',
    position ? '<th class="num">Out</th>' : '',
  ].join('');
  const rows = stops
    .map((s, i) => {
      const cells = [
        `<td>${i + 1}</td><td>${s.inLap}</td><td>${dayMonth(s.startedAt)}, ${clock(s.startedAt)}</td>`,
        timed ? `<td class="num">${s.lane === null ? '–' : `${f1(s.lane)} s`}</td><td class="num"><b>${s.stationary === null ? '–' : `${f1(s.stationary)} s`}</b></td>` : '',
        tyres ? `<td>${s.tyresChanged === 4 ? 'New set' : s.tyresChanged ? `${s.tyresChanged} changed` : 'No'}</td>` : '',
        fuel ? `<td class="num">${(s.fuelAdded ?? 0) > 0.5 ? `+${Math.round(s.fuelAdded!)} L` : '–'}</td>` : '',
        `<td class="num">${s.timeLost === null ? '–' : `${f1(s.timeLost)} s`}</td>`,
        position ? `<td class="num">${s.positionOut ? `P${s.positionOut}` : '–'}</td>` : '',
      ];
      return `<tr>${cells.join('')}</tr>`;
    })
    .join('');
  const totalLane = stops.reduce((a, s) => a + (s.lane ?? 0), 0);
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>
  <p class="note">Time lost is the in and out laps against two typical laps.${timed ? ` ${Math.round(totalLane)} s in the pit lane in all.` : ' Laps saved before the app timed stops show only the laps.'}</p>`;
}

function cornerTable(data: ReportData): string {
  const corners = data.insights?.corners ?? [];
  if (corners.length === 0) return '';
  const rows = corners
    .map(
      (c) =>
        `<tr><td><b>${esc(c.corner.name)}</b></td><td class="num">${c.bestTime.toFixed(3)} s <span class="muted">(${c.bestLap})</span></td><td class="num">${c.meanTime.toFixed(
          2,
        )} s</td><td class="num">±${c.stdDev.toFixed(2)}</td><td class="num">${Math.max(0, c.meanTime - c.bestTime).toFixed(2)} s</td></tr>`,
    )
    .join('');
  return `<table class="corner-table${corners.length > 9 ? ' compact' : ''}"><thead><tr><th>Corner</th><th class="num">Best (lap)</th><th class="num">Average</th><th class="num">Spread</th><th class="num">Lost on average</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function lapNote(data: ReportData, lap: LapSummary, i: number): string {
  const notes: string[] = [];
  if (data.stops.some((s) => s.inLap === lap.lap)) notes.push('Pit in');
  else if (data.stops.some((s) => s.outLap === lap.lap)) notes.push('Pit out');
  else if (lap.kind === 'out') notes.push('Out lap');
  else if (lap.kind === 'partial') notes.push(i === 0 ? 'Start' : 'Part lap');
  if (data.breaks.some((b) => b.index === i)) notes.push('Resumed');
  if (!lap.valid) notes.push('Invalid');
  if (lap.lap === data.insights?.bestLap?.lap) notes.push('Best');
  const flags = (lap.context?.flags ?? []).filter((f) => f !== 'green').map((f) => FLAG_NAMES[f]).filter(Boolean);
  if (flags.length) notes.push(`${[...new Set(flags)].join(', ')} flag`);
  return notes.join(', ');
}

function lapTables(data: ReportData): string {
  const { laps } = data;
  const race = data.race;
  const bestLap = data.insights?.bestLap?.lap;
  const row = (lap: LapSummary) => {
    const i = laps.indexOf(lap);
    const sectors = lap.sectors
      .map((v, k) =>
        v === null ? '<td class="num muted">–</td>' : `<td class="num${data.bestSectors[k] !== null && Math.abs(v - data.bestSectors[k]!) < 1e-6 ? ' purple' : ''}">${v.toFixed(3)}</td>`,
      )
      .join('');
    const lead = leadAt(lap);
    const raceCells = race
      ? `<td class="num">${lap.context?.position ? `P${lap.context.position}` : '–'}</td><td class="num">${lead === null ? '–' : signed(lead)}</td>`
      : '';
    return `<tr${lap.lap === bestLap && isClean(lap) ? ' class="best"' : ''}><td>${lap.lap}</td><td class="num">${lapTime(lap.lapTime)}</td>${sectors}${raceCells}<td class="muted">${esc(
      lapNote(data, lap, i),
    )}</td></tr>`;
  };
  const head = `<thead><tr><th>Lap</th><th class="num">Time</th><th class="num">S1</th><th class="num">S2</th><th class="num">S3</th>${
    race ? '<th class="num">Pos</th><th class="num">Gap</th>' : ''
  }<th></th></tr></thead>`;
  const table = (rows: LapSummary[]) => `<table class="laps">${head}<tbody>${rows.map(row).join('')}</tbody></table>`;
  // Two columns of up to 35 laps a page.
  const blocks: string[] = [];
  for (let start = 0; start < laps.length; start += 70) {
    const chunk = laps.slice(start, start + 70);
    const half = Math.ceil(chunk.length / 2);
    blocks.push(
      chunk.length > 12 ? `<div class="two lap-block">${table(chunk.slice(0, half))}${table(chunk.slice(half))}</div>` : `<div class="lap-block">${table(chunk)}</div>`,
    );
  }
  return blocks.join('');
}

// ---------- the page ----------

const STYLE = `
@page { size: A4; margin: 13mm 15mm 15mm;
  @bottom-right { content: counter(page) ' / ' counter(pages); font-size: 7.5pt; color: ${C.muted}; }
}
* { box-sizing: border-box; }
html { background: #d9d8d2; }
body { margin: 0; font-family: 'Segoe UI', system-ui, -apple-system, Roboto, Arial, sans-serif; color: ${C.ink}; font-size: 9.5pt; line-height: 1.4;
  -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.toolbar { position: sticky; top: 0; z-index: 1; display: flex; gap: 12px; align-items: center; justify-content: center; padding: 10px; background: #2b2a27; color: #f3f2ee; font-size: 10pt; }
.toolbar button { font: inherit; font-weight: 600; padding: 6px 16px; border-radius: 6px; border: 0; background: #f3f2ee; color: #0b0b0b; cursor: pointer; }
.toolbar span { color: #c3c2b7; }
.sheet { width: 210mm; margin: 16px auto; background: #fff; padding: 13mm 15mm 15mm; box-shadow: 0 2px 12px rgba(0,0,0,0.18); }
.chapter + .chapter { break-before: page; margin-top: 12mm; padding-top: 10mm; border-top: 1px dashed ${C.axis}; }
@media print {
  html { background: #fff; }
  .toolbar { display: none; }
  .sheet { width: auto; margin: 0; padding: 0; box-shadow: none; }
  .chapter + .chapter { margin-top: 0; padding-top: 0; border-top: 0; }
}
section, figure, .keep { break-inside: avoid; }
figure { margin: 0; }
.kicker { font-size: 8pt; letter-spacing: 0.08em; text-transform: uppercase; color: ${C.muted}; margin: 0 0 1mm; }
h1 { font-size: 24pt; line-height: 1.1; margin: 0; letter-spacing: -0.01em; }
h2 { font-size: 13pt; margin: 0 0 1.5mm; break-after: avoid; }
h3 { font-size: 10pt; margin: 0 0 1mm; break-after: avoid; }
.sub { color: ${C.ink2}; margin: 1.5mm 0 0; font-size: 10pt; }
.hero { margin: 6mm 0 5mm; padding: 4mm 5mm; border-left: 4px solid ${C.good}; background: ${C.wash}; font-size: 12.5pt; font-weight: 600; line-height: 1.35; }
.tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; margin-bottom: 6mm; }
.tile { border: 1px solid ${C.grid}; border-radius: 2.5mm; padding: 3mm 3.5mm; }
.tile .label { font-size: 7.5pt; color: ${C.muted}; text-transform: uppercase; letter-spacing: 0.05em; }
.tile .value { font-size: 17pt; font-weight: 700; line-height: 1.15; font-variant-numeric: tabular-nums; }
.tile .note { font-size: 8pt; color: ${C.ink2}; }
section { margin-bottom: 5mm; }
.caption { color: ${C.ink2}; margin: 0 0 1.5mm; font-size: 9pt; }
.legend { display: flex; flex-wrap: wrap; gap: 1mm 5mm; font-size: 8pt; color: ${C.ink2}; margin-top: 1mm; }
.legend i { display: inline-block; width: 4mm; height: 2.4mm; border-radius: 0.6mm; margin-right: 1.2mm; vertical-align: -0.2mm; }
.legend i.line { height: 0; border-top: 2px solid; border-radius: 0; vertical-align: 0.6mm; }
.legend i.dash { height: 0; border-top: 2px dashed; border-radius: 0; vertical-align: 0.6mm; }
.story { margin: 0; padding-left: 4.5mm; }
.story li { margin-bottom: 1.4mm; }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: 6mm; align-items: start; }
.map-split { grid-template-columns: 1.25fr 1fr; align-items: center; }
table { width: 100%; border-collapse: collapse; font-size: 8.6pt; font-variant-numeric: tabular-nums; }
th { text-align: left; font-weight: 600; color: ${C.muted}; font-size: 7.5pt; text-transform: uppercase; letter-spacing: 0.04em; border-bottom: 1px solid ${C.axis}; padding: 1.2mm 2mm 1.2mm 0; }
td { padding: 1.3mm 2mm 1.3mm 0; border-bottom: 1px solid ${C.grid}; }
tr { break-inside: avoid; }
td.num, th.num { text-align: right; }
.muted { color: ${C.muted}; }
.note { font-size: 8pt; color: ${C.ink2}; margin: 1.5mm 0 0; }
.coach { list-style: none; margin: 0; padding: 0; display: grid; gap: 2.2mm; }
.coach li { padding: 2mm 3mm; border-left: 3px solid ${C.lap}; background: ${C.wash}; break-inside: avoid; }
.coach.habits li { border-left-color: ${C.warning}; }
.coach span { color: ${C.ink2}; font-size: 8.6pt; }
.coach .gain { float: right; margin-left: 2mm; font-weight: 650; color: ${C.ink}; font-size: 8.6pt; }
.tyre-row { display: grid; grid-template-columns: repeat(5, 1fr); gap: 3mm; }
.tyres { break-inside: avoid; }
.tyres-title { margin: 0 0 1mm; font-weight: 650; font-size: 9pt; }
.tyres-title span { color: ${C.muted}; font-weight: 400; }
.tyre-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1.2mm; }
.tyre { border-radius: 1.5mm; padding: 1.8mm 1mm; text-align: center; }
.tyre b { display: block; font-size: 11pt; }
.tyre span { font-size: 7.5pt; }
table.laps { font-size: 8pt; }
table.laps td, table.laps th { padding: 1.1mm 1.6mm 1.1mm 0; }
table.laps tr.best td { font-weight: 700; color: ${C.good}; }
td.purple { color: ${C.purple}; font-weight: 700; }
.lap-block { break-inside: avoid; margin-bottom: 4mm; }
.corner-table { margin-top: 3mm; }
.corner-table.compact td { padding-top: 0.7mm; padding-bottom: 0.7mm; }
`;

const legend = (items: [string, string][]) => `<div class="legend">${items.map(([swatch, label]) => `<span>${swatch}${esc(label)}</span>`).join('')}</div>`;
const swatch = (colour: string, kind: '' | 'line' | 'dash' = '') =>
  kind ? `<i class="${kind}" style="color:${colour}"></i>` : `<i style="background:${colour}"></i>`;

export function renderReport(data: ReportData, options: ReportOptions): string {
  locale = options.locale;
  const { session, laps, insights, best, typical, stops, stints } = data;
  const units = options.units;
  const game = GAME_NAMES[sessionGame(session)].full;
  const type = SESSION_LABELS[session.sessionType];
  const summary = summarise(data, options);
  const title = reportTitle(data);
  const footer = `${sessionName(data)} · ${type} · ${game}`;
  const first = laps[0]?.startedAt ?? session.startedAt;
  const lastAt = laps.length ? laps[laps.length - 1].startedAt : session.updatedAt;
  const chapters: string[] = [];

  // 1. The summary.
  chapters.push(`
  <p class="kicker">${esc(type)} report · ${esc(game)}</p>
  <h1>${esc(sessionName(data))}</h1>
  <p class="sub">${esc([session.car, session.carClass].filter(Boolean).join(' · ') || 'Car not named')} · ${esc(dateRange(first, lastAt))}${
    session.driver ? ` · ${esc(session.driver)}` : ''
  }</p>
  <div class="hero">${esc(summary.hero)}</div>
  <div class="tiles">${summary.tiles
    .map((t) => `<div class="tile"><div class="label">${esc(t.label)}</div><div class="value">${esc(t.value)}</div><div class="note">${esc(t.note)}</div></div>`)
    .join('')}</div>
  ${
    laps.some((l) => l.lapTime !== null)
      ? `<figure>
    <h2>Lap by lap</h2>
    <p class="caption">Every lap${stops.length ? '. Pit laps are marked along the top' : ''}; laps slower than the scale sit along the top as open circles.</p>
    ${lapTimeChart(data, options.locale)}
    ${legend([
      [swatch(C.lap), 'Clean lap'],
      [`<i style="background:#fff;border:1.2px solid ${C.lap}"></i>`, 'Not a clean lap'],
      ...(insights?.bestLap ? [[swatch(C.good), 'Best lap'] as [string, string]] : []),
      ...(stints.some((s) => s.typicalLap !== null) ? [[swatch(C.ref, 'dash'), 'Typical lap of the stint'] as [string, string]] : []),
    ])}
  </figure>`
      : ''
  }
  ${summary.story.length ? `<section><h2>How it went</h2><ul class="story">${summary.story.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></section>` : ''}
  `);

  // 2. The running order, stints, conditions and stops.
  const gaps = data.race ? gapChart(data) : '';
  const running = gaps || (data.race ? positionChart(data) : '');
  const pace = stintPaceChart(data);
  const conditions = conditionsChart(data, units);
  const second = [
    running
      ? `<figure><h2>${gaps ? 'The gap' : 'Position'}</h2><p class="caption">${
          gaps
            ? 'Gap to the car behind while in front, at the end of each lap. Red is time behind the car ahead. Paler bars are pit laps.'
            : 'Place in the running order at the end of each lap.'
        }</p>${running}</figure>`
      : '',
    stints.length ? `<section><h2>Stints</h2>${stintTable(data, units)}</section>` : '',
    pace || conditions
      ? `<div class="two keep">${pace ? `<section><h3>Pace by stint</h3>${pace}</section>` : ''}${
          conditions
            ? `<section><h3>Conditions</h3>${conditions}</section>`
            : ''
        }</div>`
      : '',
    stops.length ? `<section><h2>Pit stops</h2>${pitTable(data)}</section>` : '',
  ].join('');
  if (second.trim()) chapters.push(second);

  // 3. The best lap.
  if (best) {
    const bestSummary = laps.find((l) => l.lap === best.lap)!;
    const flat = best.throttle.filter((t) => t >= 0.95).length / Math.max(1, best.throttle.length);
    const context = bestSummary.context;
    const typicalSummary = typical ? laps.find((l) => l.lap === typical.lap) : undefined;
    const delta = typical ? lapDelta(best, typical, data.corners) : null;
    const rows: [string, string][] = [
      ['Sectors', bestSummary.sectors.map((v) => (v === null ? '–' : v.toFixed(3))).join(' · ')],
      ['Best sectors of the session', data.bestSectors.map((v) => (v === null ? '–' : v.toFixed(3))).join(' · ')],
    ];
    if (insights?.idealLapTime) rows.push(['Ideal lap, best run per corner', formatLapTime(insights.idealLapTime)]);
    rows.push(['Top speed', `${Math.round(speedIn(bestSummary.topSpeed, units.speed))} ${speedLabel(units.speed)}`]);
    rows.push(['Flat out', `${Math.round(flat * 100)}% of the lap`]);
    if (context && (context.airC !== 0 || context.trackC !== 0)) {
      rows.push(['Air / track', `${Math.round(temperatureIn(context.airC, units.temperature))}° / ${Math.round(temperatureIn(context.trackC, units.temperature))}°`]);
    }
    if (bestSummary.tyrePressureAvg.every((v) => v > 0)) {
      const p = (w: number) => pressureIn(bestSummary.tyrePressureAvg[w], units.pressure).toFixed(units.pressure === 'kpa' ? 0 : units.pressure === 'bar' ? 2 : 1);
      rows.push([`Tyre pressures, ${pressureLabel(units.pressure)}`, `${p(0)} ${p(1)} · ${p(2)} ${p(3)}`]);
    }
    const map = trackMap(best, data.corners, units, options.mirror);
    chapters.push(`
    <h2>Your best lap: ${formatLapTime(best.lapTime)}, lap ${best.lap}</h2>
    <p class="caption">${
      typical && typicalSummary
        ? `Against a typical lap: lap ${typical.lap} at ${formatLapTime(typical.lapTime)}, the median of your ${data.clean.length} clean laps.`
        : 'Your quickest clean lap of the session.'
    }</p>
    <div class="two map-split keep">
      <div>${map}${
        map
          ? `${legend([
              [swatch(C.brake), 'Braking'],
              [swatch(C.coast), 'Part throttle or coasting'],
              [swatch(C.throttle), 'Flat out'],
            ])}<p class="note">Numbers are the speed at each corner's slowest point, ${speedLabel(units.speed)}. The bar marks the start/finish line, the arrow the way round.</p>`
          : ''
      }</div>
      <div><h3>Lap ${best.lap} in numbers</h3><table><tbody>${rows
        .map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${esc(v)}</td></tr>`)
        .join('')}</tbody></table>${
        insights?.idealLapTime
          ? `<p class="note">Your best run through every corner adds up to ${(best.lapTime - insights.idealLapTime).toFixed(2)} s quicker than this lap: no single lap put them all together.</p>`
          : ''
      }</div>
    </div>
    <figure style="margin-top:4mm"><h3>Speed</h3>${speedChart(best, typical, data.corners, units)}${legend([
      [swatch(C.lap, 'line'), `Best lap ${best.lap}`],
      ...(typical ? [[swatch(C.ref, 'line'), `Typical lap ${typical.lap}`] as [string, string]] : []),
      ...(data.corners.length ? [[`<i style="background:${C.wash};border:1px solid ${C.grid}"></i>`, 'Corners'] as [string, string]] : []),
    ])}</figure>
    ${
      typical && delta
        ? `<figure><h3>Time the typical lap gives away</h3>${deltaChart(best, typical, data.corners)}<p class="note">The line climbs where the typical lap is slower than the best.${
            data.corners.length && delta.delta.length
              ? ` ${delta.inCorners.toFixed(2)} s of the ${delta.delta[delta.delta.length - 1].toFixed(2)} s goes in the shaded corners.`
              : ''
          }</p></figure>`
        : ''
    }`);
  }

  // 4. The corners: where time goes, and what to do about it.
  if (insights && insights.corners.length) {
    const lost = insights.corners.reduce((a, c) => a + Math.max(0, c.meanTime - c.bestTime), 0);
    const worst = insights.corners.reduce((a, c) => (c.meanTime - c.bestTime > a.meanTime - a.bestTime ? c : a));
    const tips = insights.focus.slice(0, 4).map((t) => {
      const words = describeTip(t, units);
      return `<li><b>${esc(words.title)}</b> <span class="gain">${t.timeLost.toFixed(2)} s</span><br><span>${esc(words.detail)}</span></li>`;
    });
    const habits = insights.habits.slice(0, 4).map((h) => {
      const words = describeHabit(h, units);
      return `<li><b>${esc(words.title)}</b> <span class="gain">${h.count} of ${h.outOf} laps</span><br><span>${esc(words.detail)}</span></li>`;
    });
    chapters.push(`
    <figure><h2>Where an average lap loses time</h2>
    <p class="caption">Average time in each corner against your best run through it, over ${insights.lapsAnalysed} clean laps. Together that's ${lost.toFixed(2)} s a lap; ${esc(
      worst.corner.name,
    )} gives away the most.</p>
    ${cornerLossChart(insights.corners, units)}</figure>
    ${cornerTable(data)}
    ${
      tips.length || habits.length
        ? `<div class="two" style="margin-top:5mm">${
            tips.length
              ? `<section><h3>To find on your best lap</h3><p class="caption">Corners where lap ${insights.bestLap?.lap} was slower than your best run through them, biggest gain first.</p><ul class="coach">${tips.join('')}</ul></section>`
              : ''
          }${
            habits.length
              ? `<section><h3>Habits over the session</h3><p class="caption">The same thing costing time lap after lap.</p><ul class="coach habits">${habits.join('')}</ul></section>`
              : ''
          }</div>`
        : ''
    }`);
  }

  // 5. Tyres.
  const grids = stints.filter((s) => s.tyreTemp && s.tyrePressure);
  const temps = wheelChart(data, 'tyreTempAvg', units);
  const pressures = wheelChart(data, 'tyrePressureAvg', units);
  if (grids.length || temps || pressures) {
    const all = grids.flatMap((s) => s.tyreTemp as number[]);
    const range: [number, number] = all.length ? [Math.min(...all) - 5, Math.max(...all)] : [60, 110];
    const changed = stops.filter((s) => (s.tyresChanged ?? 0) > 0).length;
    chapters.push(`
    <h2>Tyres</h2>
    <p class="caption">Average temperature and pressure through each stint's clean laps${stops.some((s) => s.tyresChanged !== null) ? `. Tyres were changed at ${plural(changed, 'stop')}` : ''}.</p>
    ${grids.length ? `<div class="tyre-row">${grids.map((s) => tyreGrid(s, units, range)).join('')}</div>` : ''}
    ${temps ? `<figure style="margin-top:5mm"><h3>Temperatures through each lap</h3>${temps}</figure>` : ''}
    ${pressures ? `<figure><h3>Pressures through each lap</h3>${pressures}<p class="note">Each lap's average, leaving out pit laps.</p></figure>` : ''}`);
  }

  // 6. Every lap.
  if (laps.length) {
    chapters.push(`
    <h2>Every lap</h2>
    <p class="caption">Sectors in purple are the best of the session.${data.race ? ' Gap is to the car behind while in front, or behind the car ahead when negative.' : ''}</p>
    ${lapTables(data)}`);
  }

  return `<!DOCTYPE html>
<html lang="${esc(options.locale ?? 'en')}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}
@page { @bottom-left { content: "${footer.replace(/["\\<>\n\r]/g, '')}"; font-size: 7.5pt; color: ${C.muted}; } }
</style></head><body>
<div class="toolbar"><button type="button" onclick="window.print()">Save as PDF</button><span>Choose “Save as PDF” as the printer. The pages print as A4.</span></div>
<main class="sheet">${chapters.map((c) => `<div class="chapter">${c}</div>`).join('')}</main>
</body></html>`;
}
