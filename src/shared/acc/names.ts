/**
 * ACC names cars and tracks by internal ids ("ferrari_296_gt3", "brands_hatch").
 * These turn them into the names people use. Unknown ids (new content) are tidied
 * up rather than left raw, so a new car or track still reads well.
 */

const TRACKS: Record<string, string> = {
  barcelona: 'Barcelona',
  brands_hatch: 'Brands Hatch',
  cota: 'Circuit of the Americas',
  donington: 'Donington Park',
  hungaroring: 'Hungaroring',
  imola: 'Imola',
  indianapolis: 'Indianapolis',
  kyalami: 'Kyalami',
  laguna_seca: 'Laguna Seca',
  misano: 'Misano',
  monza: 'Monza',
  mount_panorama: 'Mount Panorama',
  nurburgring: 'Nürburgring',
  nurburgring_24h: 'Nürburgring 24h',
  oulton_park: 'Oulton Park',
  paul_ricard: 'Paul Ricard',
  red_bull_ring: 'Red Bull Ring',
  silverstone: 'Silverstone',
  snetterton: 'Snetterton',
  spa: 'Spa-Francorchamps',
  suzuka: 'Suzuka',
  valencia: 'Valencia',
  watkins_glen: 'Watkins Glen',
  zandvoort: 'Zandvoort',
  zolder: 'Zolder',
};

const CARS: Record<string, string> = {
  amr_v12_vantage_gt3: 'Aston Martin V12 Vantage GT3',
  amr_v8_vantage_gt3: 'Aston Martin V8 Vantage GT3',
  amr_v8_vantage_gt4: 'Aston Martin V8 Vantage GT4',
  bmw_m2_cs_racing: 'BMW M2 CS Racing',
  jaguar_g3: 'Emil Frey Jaguar G3',
  lamborghini_gallardo_rex: 'Reiter Engineering R-EX GT3',
  porsche_718_cayman_gt4_mr: 'Porsche 718 Cayman GT4 MR',
  porsche_991_gt2_rs_mr: 'Porsche 991 GT2 RS MR',
  porsche_991ii_gt3_cup: 'Porsche 991 II GT3 Cup',
  porsche_991ii_gt3_r: 'Porsche 991 II GT3 R',
  porsche_935: 'Porsche 935',
};

/** Words that keep a particular spelling when an unknown id is tidied up. */
const WORDS: Record<string, string> = {
  amg: 'AMG',
  amr: 'Aston Martin',
  bmw: 'BMW',
  evo: 'Evo',
  ii: 'II',
  ktm: 'KTM',
  lms: 'LMS',
  mclaren: 'McLaren',
  mercedes: 'Mercedes-AMG',
  nsx: 'NSX',
  gt: 'GT',
  rs: 'RS',
  st: 'ST',
  xbow: 'X-Bow',
};

function tidy(id: string): string {
  return id
    .replace(/gt_r/gi, 'gtr')
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((word) => {
      const lower = word.toLowerCase();
      if (WORDS[lower]) return WORDS[lower];
      if (lower === 'gtr') return 'GT-R';
      // Model codes like gt3, r8, 488, 720s, m4: upper case, as they're written.
      if (/\d/.test(lower) || lower.length <= 2) return lower.toUpperCase();
      return lower[0].toUpperCase() + lower.slice(1);
    })
    .join(' ')
    // "Mercedes-AMG AMG GT3" from mercedes_amg_gt3.
    .replace('Mercedes-AMG AMG', 'Mercedes-AMG');
}

/**
 * Circuit lengths, metres. ACC leaves the static page's spline length empty, and the
 * position along the lap only comes as a fraction, so the length turns it into metres.
 * Distances only need to be consistent from lap to lap, so the published length is
 * close enough; a track missing here is measured as you drive (see AccFeed).
 */
const TRACK_LENGTHS: Record<string, number> = {
  barcelona: 4655,
  brands_hatch: 3908,
  cota: 5513,
  donington: 4020,
  hungaroring: 4381,
  imola: 4909,
  indianapolis: 4167,
  kyalami: 4522,
  laguna_seca: 3602,
  misano: 4226,
  monza: 5793,
  mount_panorama: 6213,
  nurburgring: 5137,
  nurburgring_24h: 25378,
  oulton_park: 4307,
  paul_ricard: 5770,
  red_bull_ring: 4318,
  silverstone: 5891,
  snetterton: 4779,
  spa: 7004,
  suzuka: 5807,
  valencia: 4005,
  watkins_glen: 5552,
  zandvoort: 4259,
  zolder: 4011,
};

/** The circuit's length in metres, or null for a track this doesn't know. */
export function accTrackLength(id: string): number | null {
  return TRACK_LENGTHS[id.trim().toLowerCase()] ?? null;
}

export function accTrackName(id: string): string {
  return TRACKS[id.trim().toLowerCase()] ?? tidy(id);
}

export function accCarName(id: string): string {
  return CARS[id.trim().toLowerCase()] ?? tidy(id);
}

/** The championship class a car races in, from its id. */
export function accCarClass(id: string): string {
  const lower = id.toLowerCase();
  if (lower.includes('gt4')) return 'GT4';
  if (lower.includes('gt2') || lower === 'porsche_935') return 'GT2';
  if (lower.includes('m2_cs')) return 'TCX';
  if (/(_cup|_st(_|$)|challenge)/.test(lower)) return 'GTC';
  return 'GT3';
}
