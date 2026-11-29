# Assetto Corsa Competizione telemetry

The dashboard reads Assetto Corsa Competizione (ACC) as well as Automobilista 2. You don't
choose: it listens for both games at once and follows whichever one you're driving. This
page explains how the two games share telemetry differently, and how the app makes them
look the same to everything else (laps, coaching, the car setup page).

## Setting it up

There's nothing to set up in ACC. Run the dashboard on the Windows PC you race on
(`npm start`, or double-click `start-windows.bat`), start ACC and drive. The header badge
reads **Live · ACC** once a session is running.

If ACC runs as administrator, run the dashboard as administrator too: Windows won't let a
normal program read memory shared by an elevated one. The Settings page shows the reason
when ACC can't be read.

## How the two games differ

| | Automobilista 2 | Assetto Corsa Competizione |
|---|---|---|
| **How it's sent** | UDP broadcast, port 5606 ("Project CARS 2" protocol) | Windows shared memory: `Local\acpmf_physics`, `Local\acpmf_graphics`, `Local\acpmf_static` |
| **Who can read it** | Any computer on the network | Only programs on the same PC (Windows only) |
| **Push or pull** | The game pushes packets about 60 times a second | Apps read the memory whenever they like; nothing says when it changed except a packet counter |
| **Structure** | 8 packet types, sent at different rates | 3 pages: physics (800 bytes, every physics step, about 333 a second), graphics (1,588 bytes, every rendered frame), static (820 bytes, once per session) |
| **Lap position** | Whole metres into the lap | A fraction of the lap (0 to 1) along the track's spline |
| **Track length** | Sent | **Not sent** (the field exists but ACC leaves it at 0) |
| **Lap time** | Seconds (float) | Milliseconds (integer); "no time" is 2147483647 |
| **Gear** | −1 reverse, 0 neutral, 1 first | 0 reverse, 1 neutral, 2 first |
| **Tyre pressure** | Ambiguous (PSI or kPa, detected) | PSI |
| **Player's car** | Not named (you pick it) | Named |
| **Lap invalid** | A bit in the timings packet | `isValidLap` on the graphics page |
| **Pit status** | Pit mode: driving in, in the pit, driving out, garage | Two flags: in the pit box, in the pit lane |

ACC also has a UDP "broadcasting" protocol (`broadcasting.json`, port 9000), but it's meant
for spectator and timing tools: positions, lap times and track position for every car, with no
pedals, steering, g-forces, suspension or tyres. A driving coach needs those, so the app reads
shared memory instead.

## The bridge

Node.js can't open Windows shared memory without a native module, and this project avoids
native modules so it installs anywhere with plain `npm install`. Instead, on Windows the server
starts a small PowerShell script,
[`src/server/sources/acc-bridge.ps1`](../src/server/sources/acc-bridge.ps1), which uses .NET
(part of every Windows install) to open the three pages read-only and copy them out about 60
times a second. It:

- waits quietly while ACC isn't running, and picks it up when it starts;
- copies a page again if its packet counter changed mid-copy, since the game doesn't lock
  the memory while it writes;
- sends a frame only when the physics or graphics counter has moved, plus two a second
  regardless, so the dashboard knows ACC is still there when it's paused;
- lets go of the memory and opens it again when nothing has changed for 3 seconds, because
  Windows keeps shared memory alive while any program holds it open, and ACC's last values
  would otherwise look live after it quits;
- exits when the dashboard does.

Each frame is the raw pages with a 16-byte header (see
[`src/shared/acc/frames.ts`](../src/shared/acc/frames.ts)). Frames are also what recordings
store, so ACC sessions record and replay on any computer, a Mac included.

The page layouts are in [`src/shared/acc/layouts.ts`](../src/shared/acc/layouts.ts), checked
against Kunos' *ACC Shared Memory Documentation* (v1.8.12) with `#pragma pack(4)` and two-byte
`wchar_t` strings. A test checks every field sits on the right boundary and every page ends at
its documented size.

## Making ACC look like AMS2

Everything after the decoder (laps, the live delta, coaching, the car setup page) works on one
kind of sample. [`src/server/telemetry/acc-feed.ts`](../src/server/telemetry/acc-feed.ts) turns
ACC's pages into that sample:

- **Distance.** The lap fraction times the circuit's length. Since ACC doesn't send the length,
  the app has a table of every ACC circuit's published length; a circuit missing from it (new
  content) is measured over the first quarter-lap you drive. Distances only need to be
  consistent from lap to lap, so a length out by a few metres doesn't matter.
- **At the line.** ACC doesn't change the lap count, the lap clock and the spline position at
  the same moment. The spline's start can be a few metres from the timing line, and the lap
  clock can reset a moment before the lap count goes up. Each is kept with the lap it belongs
  to, so a lap never loses its last metres or gains the next lap's first.
- **Rates.** The graphics page (timing, position) can lag the physics page, so between updates
  the lap clock and distance are carried forward with the bridge's own clock.
- **Signs.** ACC doesn't document which way its channels point. The app learns them from the
  first corners you drive: the car's direction of travel in the world says which way it's
  turning, and steering, yaw rate and lateral g are matched to it; longitudinal g is matched to
  speeding up and slowing down. Driving ACC 1.10 at Monza showed every channel already agrees
  with AMS2's conventions (steering right is positive and goes with negative yaw rate and
  lateral g; longitudinal g is positive accelerating), and the server prints what it learned:
  `ACC axes learned from driving: steering as sent, …`.
- **Maps.** ACC's world is mirrored relative to AMS2's, so one axis is flipped and clockwise
  circuits draw clockwise in both games. Each game has its own **Mirror the track map**
  switch in Settings in case your install differs.
- **Original Assetto Corsa** uses the same shared-memory names with different pages. Its
  version string starts `1.7`, and the app ignores it rather than misreading it.

### What ACC doesn't share

| Channel | Effect |
|---|---|
| Ride height | Bottoming and ride height on the car setup page stay empty |
| Wheels touching the ground | Wheel lift isn't detected |
| Surface under each wheel (kerbs, grass) | The **Track use** card isn't available; trips off the track aren't counted (the lap's invalid flag still is) |
| Tyre wear | Not shown |
| Suspension velocity | Worked out from the change in suspension travel, about 60 times a second, so the fastest damper movements are approximate |

Everything else the coach and the car setup analysis use (pedals, steering, speed, gear, rpm,
g-forces, yaw rate, body velocities, suspension travel, wheel speeds, tyre and brake
temperatures, tyre pressures, fuel, position, sectors, lap validity) comes straight from ACC.

## Switching between games

Both games are listened for all the time. The game on the dashboard keeps it unless:

- it goes quiet for 3 seconds (you quit it), or
- the other game is in a session while this one sits in its menus, or
- the other game is being driven while this one is paused.

When the game changes, the session in progress ends (its finished laps are already saved), the
browser is told to start afresh, a notice says which game is now being read, and the next lap
on track starts a new session. Each session remembers its game, so the Sessions list shows it,
**Compare** only offers laps from the same game (the same circuit in another game is a
different model of it), and the all-time best used for the live delta comes from the same game.

Recordings are saved as `.ams2rec` for AMS2 and `.accrec` for ACC. Both use the same
container, and a replay reads either.

## Trying it without ACC

```bash
npm run demo:acc
```

runs the simulated driver through the same conversion: its packets are turned into the frames
the bridge would send, with ACC's units and axes. To see the dashboard switch games, start the
dashboard on a spare port and send it each game in turn:

```bash
npm start -- --udp-port 5611 --no-acc
npm run demo:send-udp -- --port 5611
npm run demo:send-udp -- --port 5611 --game acc
```

Stop the first sender before starting the second; three seconds later the dashboard moves
over to ACC.
