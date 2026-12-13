// Development stand-in for rtl_tcp, so the dongle path can be exercised without a USB dongle. It greets like rtl_tcp
// (R820T tuner), logs the commands it receives, and streams 8-bit I/Q at 1.024 MS/s carrying an AM 1 kHz tone on the
// channel 200 kHz below whatever centre it is tuned to: 3 s of "transmission", 2 s of noise, repeating.
// It is a test signal, not radio. Usage: node scripts/fake-rtl-tcp.mjs [port]  (listens on 127.0.0.1 only)
import { createServer } from 'node:net';

const port = Number(process.argv[2] ?? 12345);
const FS = 1_024_000, OFFSET = -200_000;
const server = createServer((sock) => {
  console.log('client connected');
  sock.write(Buffer.from([0x52, 0x54, 0x4c, 0x30, 0, 0, 0, 5, 0, 0, 0, 29]));
  let pending = Buffer.alloc(0);
  sock.on('data', (d) => {
    pending = Buffer.concat([pending, d]);
    while (pending.length >= 5) { console.log(`command 0x${pending[0].toString(16).padStart(2, '0')} ${pending.readUInt32BE(1)}`); pending = pending.subarray(5); }
  });
  let n = 0, seed = 1;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  // 16 KiB every 8 ms is exactly 1.024 MS/s of I/Q pairs (8192 pairs × 125 per second).
  const timer = setInterval(() => {
    const out = Buffer.alloc(16_384);
    for (let k = 0; k < 8192; k++, n++) {
      const t = n / FS;
      const on = t % 5 < 3;
      const a = on ? 0.3 * (1 + 0.6 * Math.sin(2 * Math.PI * 1000 * t)) : 0;
      const ph = 2 * Math.PI * OFFSET * t;
      out[2 * k] = Math.max(0, Math.min(255, Math.round(127.5 + 127.5 * (a * Math.cos(ph) + 0.05 * rnd()))));
      out[2 * k + 1] = Math.max(0, Math.min(255, Math.round(127.5 + 127.5 * (a * Math.sin(ph) + 0.05 * rnd()))));
    }
    if (!sock.destroyed) sock.write(out);
  }, 8);
  sock.on('close', () => { clearInterval(timer); console.log('client closed'); });
  sock.on('error', () => clearInterval(timer));
});
server.listen(port, '127.0.0.1', () => console.log(`fake rtl_tcp on 127.0.0.1:${port}`));
