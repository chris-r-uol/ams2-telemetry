# How the coach works

The coach never compares you with a theoretical perfect lap or someone else's
data. Every suggestion points at something **you have already done** in this
session: your best lap, or your best run through that particular corner. If you
did it once, you can do it again.

```mermaid
flowchart LR
  A[UDP ticks<br/>~60 Hz] --> B[Lap builder<br/>laps, sectors, validity]
  B --> C[Resample by distance<br/>every 2 m]
  C --> D[Reference lap<br/>session best]
  D --> E[Corner detection<br/>speed minima]
  C --> F[Per-corner metrics]
  E --> F
  F --> G[Tips<br/>after every lap]
  F --> H[Session insights<br/>ideal lap, habits, consistency]
  D --> I[Live delta<br/>and predicted lap]
```

## 1. Laps

Ticks from the game are cut into laps using the game's lap counter. Each lap
records time, distance, speed, pedals, steering, gear, RPM, position and how many
wheels are off the track. The official lap time comes from the game's time-stats
packet; sector splits are taken where the sector changes.

A lap is **coachable** when it's a complete flying lap (not an out lap, in lap or
partial lap) and the game didn't invalidate it.

## 2. Line laps up by distance

Two laps can't be compared by time (you reach turn 3 at different moments), so
every lap is resampled onto a fixed grid: one point every 2 metres. Point 1,200 is
the same place on track in every lap, so subtracting the time at each point gives
the **delta trace**: how far ahead or behind you were, all the way round.

The **live delta** is the same idea in real time: your current lap time minus the
reference lap's time at your current distance. **Predicted lap** = reference lap
time + live delta.

## 3. Find the corners

Corners are found on your session-best lap as significant local minima in speed:
the car must slow by at least ~9 km/h to count. Flat-out kinks are ignored, since
there's nothing to coach there. Dips that never recover in between are merged into
one corner.

Each corner owns a **segment** that starts ~30 m before its braking point and runs to
the next corner's segment. Segments tile the whole lap, so the time lost in every
corner adds up exactly to the lap-time difference.

## 4. Measure each corner

For every lap and every corner:

| Metric | Meaning |
|---|---|
| Segment time | seconds from segment start to end |
| Brake point | first point where brake > 10% |
| Minimum speed | slowest point within 60 m of the apex |
| Throttle point | first point after the slowest point with throttle > 25% and brake off |
| Exit speed | speed up to 120 m after the apex |
| Coasting | metres with neither pedal applied between braking and throttle |
| Off track | two or more wheels on grass, gravel, sand or similar |

The Live page's corner cards (speed, steering, pedals, slip and trail braking) are drawn
from the braking zone to the exit, and on past it if the wheel is still turning there: in a
long corner they carry on until the wheel has been straight for 10 m, up to 150 m past the
exit and never into the next corner. The card updates once that point is passed. Exit speed,
corner time and grip used are still measured to the exit.

## 5. Turn differences into advice

When a corner costs more than **0.03 s** against the reference run, the differences
are checked in order:

| Tip | Triggered when |
|---|---|
| Brake later | braked ≥ 8 m earlier without carrying more minimum speed |
| Brake a touch earlier | braked ≥ 8 m later **and** minimum speed dropped ≥ 3 km/h |
| Don't over-drive | faster at the apex but ≥ 3 km/h slower on exit |
| Carry more speed | minimum speed ≥ 3 km/h lower |
| Back on the throttle sooner | throttle pickup ≥ 10 m later |
| Improve your exit | exit speed ≥ 3 km/h lower (when nothing above explains it) |
| Stop coasting | ≥ 15 m more coasting than the reference |
| Stay on the track | wheels off where the reference stayed on |

Thresholds live in [`src/shared/analysis/coach.ts`](../src/shared/analysis/coach.ts).

## 6. Session insights

- **Ideal lap**: your best lap minus everything it lost against your best run through
  each corner. It's the lap you've already driven, in pieces.
- **Where your best lap can improve**: the tips from that comparison, biggest first,
  each with a link to compare against the lap that did it better.
- **Habits**: a tip that shows up on at least 40% of your laps (and at least twice)
  at the same corner. Fixing a habit is worth more than fixing a one-off.
- **Consistency**: the standard deviation of clean lap times within 107% of your best.

Contact and spins are left out of habits, each corner's typical time and consistency:
a run through a corner where you were hit or spun isn't a habit, and one spin would swamp
an average. They're found the same way as on the Car setup page (sideways acceleration no
cornering or braking could produce, or the car more than 25° sideways), with a margin of
1 s before and 3 s after. Running wide isn't left out: that is a habit worth knowing about.

## 7. Grip used

Coaches plot a **g-g diagram** (the friction circle): cornering g across, braking and
accelerating g up and down. A driver using the whole tyre traces round the edge, braking
into the turn and feeding in throttle out of it; gaps inside the edge are grip left unused.
The **Last corner grip** card on the Live page draws one for every corner you drive, and the
**Grip used** card on the Car setup page does it for every corner across the whole session.

The edge isn't a tyre model. It's the most grip you've shown this session, learned from
your last six laps while driving, or from every lap on the Car setup page:

- g is averaged over ±0.1 s first, taking out kerb and bump noise.
- Laps are split into 36 km/h speed bands. In each band the limit for cornering, braking
  and accelerating is the g you reach or beat 2% of the time (at least 2 s of driving).
  Spins and contact are left out.
- Downforce only adds grip as speed rises, so cornering and braking grip seen at one speed
  is carried up to every faster band. A flat-out kink never asks for full grip, so it
  can't lower the limit.
- Between those directions, braking and turning at once is limited by the ellipse through
  them, the usual tyre friction ellipse. Accelerating is limited by what the engine gave
  at that speed.

Everything on the card is a share of that limit at that moment's speed and direction, so
100% is always the edge of the circle. Three things don't count towards grip used:

| Not counted | Why |
|---|---|
| Flat out | the engine is the limit, not the tyres |
| Changing direction | turning hard one way to hard the other within 1.5 s: grip has to pass through zero |
| Contact or a spin | it says nothing about how you drive |

The rest is split by what your feet were doing (braking, off the pedals, part throttle),
weighted by time. **Most grip left** is the stretch below 85% that left the most grip
unused (time × grip left), at least 0.4 s long. It's measured on your best run through the
corner too, for comparison.

On the Car setup page each corner shows the median over your clean laps, and **where grip
is usually left**: the phase that most laps' biggest gap fell in, at its typical distance
from the apex. The table of grip at each speed is what 100% means on the circle; where you
never braked hard at a speed, braking grip is taken to match cornering grip.

The analysis lives in [`src/shared/analysis/grip.ts`](../src/shared/analysis/grip.ts).

## 8. Brake and throttle technique

The **Brake and throttle** card looks at how the pedals were used through each corner,
against your best run through it, using the throttle pedal itself rather than the game's
throttle (which includes its own blips on downshifts):

| Measure | Meaning |
|---|---|
| To peak pressure | seconds from touching the brake to 90% of that stop's peak |
| Release | seconds from dropping below 90% of the peak to fully off (under 5%) |
| Trail | seconds still braking after turn-in; turn-in is where steering reaches 40% of the most used before the apex |
| Pickup to flat out | seconds from 25% throttle, after the brake is off, to 95% |
| Backed off | times the throttle dropped 15% or more before reaching flat out |
| While adding lock | seconds adding throttle while the steering was still increasing |

It also shows the share of the last lap spent flat out against your best lap, and picks
out the one difference from your best run most worth knowing about. The analysis lives
in [`src/shared/analysis/pedals.ts`](../src/shared/analysis/pedals.ts).

**Lock-ups** are shaded on the brake trace and labelled with the wheel that locked, with a
note saying which wheel, for how long and how far from the apex, and whether it stopped
turning completely. A lock-up is a wheel turning at least 15% slower than the car while
braking ([how it's measured](car-setup.md#lock-ups-and-wheelspin)). Wheels locking within a
few metres of each other, such as both fronts at once, count as one lock-up. Checks start
once a little straight-line running has measured each wheel's size. At glance size the card
is just the traces and one note: the lock-up if there was one, otherwise the difference from
your best run.

## 9. Trail braking: string theory

Coaches describe trail braking with a string tied from the steering wheel to the brake
pedal: as you turn in, the string pulls the brake off, so the tyres are never asked to
brake hard and turn hard at the same time. A second string ties the wheel to the
throttle on the way out: as the lock comes off, the throttle goes down.

The **Trail braking** card plots it for every corner, against your best run through it:

- **In:** brake against steering, from the first touch of the brake to the most lock in
  the corner. Steering is a share of that most lock. Following the string traces the
  diagonal from full brake with no lock to no brake at full lock. Straight-line braking
  runs down the left edge first, which is fine.
- **Out:** throttle against steering, from the most lock until flat out with the wheel
  straight. Following the string traces the diagonal from no throttle at full lock to
  full throttle with no lock.

| Measure | Meaning |
|---|---|
| Brake fully off | share of the lock on when the brake came off (under 5%); 0 means before turning in |
| Most brake with half the lock on | too much here asks the front tyres for braking and turning at once |
| Flat out | share of the lock still on when the throttle reached 95% |
| Most throttle at 80%+ lock | throttle fed in before the wheel starts to unwind |

Where the pedal asked for more grip than the tyres had left, this run's trace is marked in
the colours used across the dashboard:

- **Yellow, on the way in:** a wheel locked. The plot labels it with the wheels (◉ FL), and
  the card says how much lock and brake were on, such as *"Front left locked at 8–36% lock,
  on 70% brake"*.
- **Blue or red, on the way out:** the car understeered or oversteered on the throttle,
  using the same balance measure and ±12% threshold as the Last corner card. Neutral stays
  unmarked. Balance needs a few laps of calibration first, and the card says so until then.

Colour is never the only signal. The glance size lists the marks in words under the plots.
The full size is meant to be read at a glance while driving, so it keeps words to a minimum:

- **A chip over each plot** names what happened in that half of the corner: *◉ FL locked* or
  *No lock-ups* on the way in, *Understeer*, *Oversteer* or *Neutral* on the way out, in the
  mark's colour. *Neutral* only shows when nothing on the way out is marked at all.
- **One thing to try**, edged in the colour of what it's about. A lock-up or an oversteer
  moment comes first, since it's the tyres saying the pedal asked too much; then the
  difference from your best run most worth knowing; understeer on the throttle comes last.
- **Two rulers**, *Brake off* and *Flat out*, on the same lock scale as the plot above
  each: this run is the small dot, your best run the large grey one, and left is always
  earlier in the corner. A run that never went flat out sits open at the far end. When the
  thing to try is about one of them, such as keeping the brake on deeper, that ruler gets
  an arrow from your dot towards your best, so the arrow and the words always agree.
- **The numbers and the explanation** fold away under *Numbers, and how to read this*.

Only this run is marked: lock-ups and balance aren't kept for the best run.

Steering is smoothed over about 10 m, so a quick correction isn't read as the corner's
lock. The analysis lives in
[`src/shared/analysis/string-theory.ts`](../src/shared/analysis/string-theory.ts).

## 10. Stints: one setup against another

A session is split into **stints**: the runs between visits to the pits or garage. A setup
change happens in one of those breaks, so setting one stint against another shows what the
change did, on the same day at the same track.

The breaks are found from the lap list alone, so this works on every saved session. A new
stint starts at:

| Break | How it's found |
|---|---|
| Leaving the pits or garage | an out lap |
| Coming in | the lap after an in lap |
| A return to the garage the game didn't label | more than 20 s unaccounted for between two laps, and the next lap on fresher or cooler tyres |
| A restart | the lap count going back (a restart now starts a new session; older sessions can hold one) |

A pause leaves time unaccounted for too, but the tyres come back as worn and as warm as they
were, so it isn't a break.

With only three or four laps in a stint, one warm-up lap or one mistake would drag an average
a long way. So a stint's pace comes from its **pace laps**: the clean laps within 5% of its
best.

| Figure | Meaning |
|---|---|
| Best lap | the fastest clean lap |
| Typical lap | the median pace lap |
| Spread | standard deviation of the pace laps |
| Ideal lap | the stint's best run through every corner, combined |
| Sectors | median over the pace laps |
| Top speed, tyre temperature and pressure | median over the clean laps, tyres by wheel |
| Fuel per lap | median over the flying laps |

The Session page shows the stints side by side, each with the change from the stint before
(or any stint you choose), bands them on the lap chart with a dashed line at each typical
lap, and groups the lap list under them. You can note what you changed before each stint;
the note is saved with the session.

**Corner by corner between stints** takes two stints and gives, for every corner, the median
time through its segment over the pace laps, the slowest speed and the braking point. Corners
come from the session's best lap, so they're the same in every stint, and segments tile the
lap, so the differences add up to about the difference in typical lap. Runs through a corner
that overlap a spin or contact are left out, as in the habits.

The Car setup page can cover one stint too, and compare it with another:
[how a stint is measured](car-setup.md#stints-one-setup-against-another).

The analysis lives in [`src/shared/analysis/stints.ts`](../src/shared/analysis/stints.ts).

## 11. Slip angle

**Slip angle** is how far the car points away from where it's going, from its own sideways
and forwards velocity ([how it's measured](car-setup.md#sliding)). A few degrees is the tyres
working: in recordings of a GT3 car, the usual limit comes out at four to five. Much more
than the car usually reaches is a slide, which scrubs speed; much less, all the way through
a corner, and there may be grip left.

The **Last corner slip angle** card draws it for every corner you drive, over your best run
through that corner:

- The trace is the most the car slipped within each 2 m, not the average, so a snap lasting
  a few samples still shows.
- The dashed line is the car's **usual limit**: the slip angle it stays under for 95% of its
  cornering this session. It's learned from your laps, so the card has nothing to draw until
  a full lap has been driven.
- Where the trace is above that line the car was past its usual limit, and that stretch is
  shaded. The peak is marked in degrees, and your best run's peak with a grey dot.
- The chart is labelled **In**, **Mid** and **Out**, with mid-corner (within 15 m of the
  slowest point) shaded, so where each peak came is plain to see.

| Measure | Meaning |
|---|---|
| Most sideways | the peak through the corner |
| Where | on the way in, mid-corner (within 15 m of the slowest point) or on the exit |
| Past the usual limit | metres of the corner spent above the dashed line |

The note under the trace calls it a slide when the peak is at least one and a half times the
usual limit. Otherwise it sets the peak against your best run, and says they're much the
same when they're within a degree.

The full size is meant to be read at a glance while driving, like the Trail braking card's:
the chart fills the cell, and beside it are the same verdict in a few words (*"1.2° less
sideways than your best run"*, or *"Slid 4.5° past the limit on the exit"* edged in yellow)
and two rulers, this run the small dot and your best run the large grey one. **Most
sideways** runs from 0° to the top of the chart's scale, shaded yellow past the usual limit;
**Past the limit** runs from none of the corner to all of it. The table and the explanation
fold away under *Numbers, and how to read this*.

The angle has no direction here: it doesn't say whether the front or the rear let go. The
balance on the Last corner card does that. Below 43 km/h (the pit lane, a spin coming to
rest) it isn't measured.

The analysis lives in [`src/shared/analysis/slip.ts`](../src/shared/analysis/slip.ts).

## Limitations

- Corners are numbered in the order they're detected (T1, T2, …), which may not match
  the circuit's official names.
- Coaching is relative to you. It finds inconsistency and missed opportunities; it
  can't tell you that everyone else brakes 30 m later.
- Car setup, fuel load and tyre wear change what's possible between laps.
- A stint is a few laps. Its typical lap can rest on one or two of them (the page says how
  many), and track temperature and your own learning change between stints as well as the setup.
- Grip used is measured against your own best, so it can't show grip you've never used
  anywhere at that speed. Early in a session the limit is still low, and runs can read
  over 100%.
