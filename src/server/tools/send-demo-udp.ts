/**
 * Send simulated AMS2 packets over real UDP, to test the UDP listener (or
 * another telemetry tool) without the game.
 *
 *   npm run demo:send-udp -- --host 127.0.0.1 --port 5606 --speed 2
 *
 * With `--game acc` it sends the frames ACC's shared-memory bridge would send
 * instead. The dashboard reads those from any source, so this tries out switching
 * between games, with neither game installed.
 */
import dgram from 'node:dgram';
import { parseArgs } from 'node:util';
import { DEFAULT_UDP_PORT } from '../../shared/protocol/constants.ts';
import { AccTranscoder } from '../demo/acc-transcoder.ts';
import { DemoSimulator } from '../demo/simulator.ts';

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: String(DEFAULT_UDP_PORT) },
    speed: { type: 'string', default: '1' },
    game: { type: 'string', default: 'ams2' },
    seed: { type: 'string' },
  },
});

const port = Number(values.port);
const speed = Number(values.speed) || 1;
const acc = values.game === 'acc';
const socket = dgram.createSocket('udp4');
const send = (bytes: Uint8Array) => socket.send(bytes, port, values.host);
const transcoder = acc ? new AccTranscoder(send) : null;
const demo = new DemoSimulator(transcoder ? (bytes) => transcoder.push(bytes) : send, {
  speed,
  seed: values.seed ? Number(values.seed) : undefined,
});
demo.start();

console.log(
  `Sending simulated ${acc ? 'ACC frames' : 'AMS2 UDP packets'} to ${values.host}:${port} at ${speed}× speed. Ctrl+C to stop.`,
);
process.on('SIGINT', () => {
  demo.stop();
  socket.close();
  process.exit(0);
});
