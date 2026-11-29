/**
 * Listen for Assetto Corsa Competizione on Windows, through the shared-memory
 * bridge (acc-bridge.ps1). The bridge waits quietly while ACC isn't running, so
 * this runs all the time alongside the AMS2 UDP listener: whichever game you
 * start is picked up.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PAGE_SIZE } from '../../shared/acc/layouts.ts';

export interface AccSourceOptions {
  onPacket: (bytes: Uint8Array, at: number) => void;
  /** The bridge's state changed: waiting for ACC, reading it, or unable to. */
  onState?: (state: AccBridgeState) => void;
  /** For tests: what to run instead of PowerShell. */
  command?: { file: string; args: string[] };
}

export interface AccBridgeState {
  state: 'starting' | 'waiting' | 'connected' | 'denied' | 'error' | 'unavailable';
  detail: string;
}

const SCRIPT = fileURLToPath(new URL('./acc-bridge.ps1', import.meta.url));
const RESTART_MS = 5000;
/** Longest frame the bridge can write: three pages and a header. */
const MAX_FRAME = 16 + 0xffff * 2;

/** Splits the bridge's stdout into frames: a u32 LE length, then that many bytes. */
export class FrameReader {
  private buffer: Buffer = Buffer.alloc(0);

  /** Returns the complete frames in `chunk`, or null if the stream makes no sense. */
  push(chunk: Buffer): Uint8Array[] | null {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const frames: Uint8Array[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= 4) {
      const length = this.buffer.readUInt32LE(offset);
      if (length < 16 || length > MAX_FRAME) return null;
      if (this.buffer.length - offset - 4 < length) break;
      frames.push(new Uint8Array(this.buffer.subarray(offset + 4, offset + 4 + length)));
      offset += 4 + length;
    }
    this.buffer = this.buffer.subarray(offset);
    return frames;
  }
}

/** Why ACC can't be read on this computer, or null if it can be. */
export function accUnavailableReason(platform: NodeJS.Platform = process.platform): string | null {
  return platform === 'win32' ? null : 'ACC shares its telemetry only on Windows, through shared memory.';
}

export function startAccSource(options: AccSourceOptions): { close(): void } {
  const unavailable = options.command ? null : accUnavailableReason();
  if (unavailable) {
    options.onState?.({ state: 'unavailable', detail: unavailable });
    return { close: () => {} };
  }

  let child: ChildProcess | null = null;
  let closed = false;
  let restart: ReturnType<typeof setTimeout> | null = null;
  const report = (state: AccBridgeState) => options.onState?.(state);

  const launch = () => {
    if (closed) return;
    report({ state: 'starting', detail: 'Starting the ACC shared-memory bridge.' });
    const { file, args } = options.command ?? {
      file: 'powershell.exe',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        SCRIPT,
        '-ParentPid',
        String(process.pid),
        '-PhysicsBytes',
        String(PAGE_SIZE.physics),
        '-GraphicsBytes',
        String(PAGE_SIZE.graphics),
        '-StaticBytes',
        String(PAGE_SIZE.static),
      ],
    };
    const reader = new FrameReader();
    const proc = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child = proc;
    proc.stdout!.on('data', (chunk: Buffer) => {
      const frames = reader.push(chunk);
      if (!frames) {
        report({ state: 'error', detail: 'The ACC bridge sent something unexpected. Restarting it.' });
        proc.kill();
        return;
      }
      const at = Date.now();
      for (const frame of frames) options.onPacket(frame, at);
    });
    let errors = '';
    proc.stderr!.setEncoding('utf8');
    proc.stderr!.on('data', (text: string) => {
      errors += text;
      let newline: number;
      while ((newline = errors.indexOf('\n')) >= 0) {
        const line = errors.slice(0, newline).trim();
        errors = errors.slice(newline + 1);
        const match = line.match(/^ACC-BRIDGE (\w+) ?(.*)$/);
        if (match) report({ state: match[1] as AccBridgeState['state'], detail: match[2] });
        else if (line) report({ state: 'error', detail: line });
      }
    });
    proc.on('error', (error) => {
      report({ state: 'error', detail: `Couldn't start PowerShell for ACC: ${error.message}` });
    });
    proc.on('exit', () => {
      if (child === proc) child = null;
      if (closed) return;
      // Something went wrong in the bridge (it only exits on its own when we have). Try again shortly.
      restart = setTimeout(launch, RESTART_MS);
      restart.unref();
    });
  };

  launch();
  return {
    close: () => {
      closed = true;
      if (restart) clearTimeout(restart);
      child?.kill();
      child = null;
    },
  };
}
