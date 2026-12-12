// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ปลายทางที่ช้า (server/lib/tsgate.js): คิวต่อปลายทางไม่เกิน ~3 วินาที · เกินแล้วทิ้งทั้งชิ้นจนถึงคีย์เฟรมถัดไป
// ส่งต่อเมื่อคิวเหลือไม่ถึงครึ่ง โดยขึ้นต้นด้วย PAT + PMT + คีย์เฟรม → ถอดรหัสได้โดยไม่มี error (ไม่มีภาพแตก)
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { ROOT } = require('../lib');
const { TS, TsChunker, OutGate, backlogCap } = require(path.join(ROOT, 'server/lib/tsgate'));
const S = process.env.WORK || require('os').tmpdir();
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);

const pidOf = (b, o) => ((b[o + 1] & 0x1f) << 8) | b[o + 2];
const isKey = (b, o) => (b[o + 1] & 0x40) && (b[o + 3] & 0x20) && b[o + 4] > 0 && (b[o + 5] & 0x40);

// A destination that drains `rate` bytes per tick: writableLength behaves like a child's stdin.
function slowDest(rate) {
  const q = [];
  const dest = {
    writableLength: 0, peak: 0, out: [],
    write(b) { q.push(b); dest.writableLength += b.length; dest.peak = Math.max(dest.peak, dest.writableLength); return false; },
    credit: 0,
    tick() {
      dest.credit += rate;
      while (q.length && q[0].length <= dest.credit) { const b = q.shift(); dest.credit -= b.length; dest.writableLength -= b.length; dest.out.push(b); }
      if (!q.length) dest.credit = 0; // idle link: no saved-up burst
    },
    flush() { while (q.length) { const b = q.shift(); dest.writableLength -= b.length; dest.out.push(b); } }
  };
  return dest;
}

(async () => {
  ok('limit = 3 s of stream', backlogCap(4500) === Math.round(4660 * 1000 / 8 * 3), String(backlogCap(4500)));

  // real encoder output: H.264 keyframe every 30 frames (1 s), ~2 Mbps, 20 s
  const src = path.join(S, 'outgate-src.ts');
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0', '-b:v', '2000k', '-maxrate', '2000k', '-bufsize', '2000k',
    '-c:a', 'aac', '-b:a', '128k', '-f', 'mpegts', '-mpegts_flags', '+resend_headers', src], { encoding: 'utf8' });
  ok('fixture encoded', r.status === 0, r.stderr);
  const data = fs.readFileSync(src);

  // keyframes found = number of GOPs
  const ts = new TsChunker();
  const pieces = [];
  for (let i = 0; i < data.length; i += 65536) pieces.push(...ts.push(data.subarray(i, i + 65536)));
  const keys = pieces.filter(p => p.key).length;
  ok('keyframes detected on the video PID (RAI)', ts.hasVideo && keys === 20, `keys=${keys}`);
  ok('chunks are whole packets and a keyframe always starts a chunk', pieces.every(p => p.buf.length % TS === 0 && (!p.key || isKey(p.buf, 0))) &&
    pieces.every(p => { for (let o = TS; o < p.buf.length; o += TS) if (pidOf(p.buf, o) === ts.videoPid && isKey(p.buf, o)) return false; return true; }));
  ok('chunks hold whole PES (one PES start each)', pieces.every(p => { let n = 0; for (let o = 0; o < p.buf.length; o += TS) if ((p.buf[o + 1] & 0x40) && pidOf(p.buf, o) !== 0 && pidOf(p.buf, o) !== pidOf(ts.tables[1], 0) && pidOf(p.buf, o) !== 0x11) n++; return n <= 1; }));

  // slow destination: drains 60% of the stream rate, limit 1 s of stream
  const bytesPerSec = data.length / 20;
  const cap = Math.round(bytesPerSec);
  const ts2 = new TsChunker();
  const gate = new OutGate(true);
  const dest = slowDest(Math.round(bytesPerSec * 0.6 / 50));
  const step = Math.round(bytesPerSec / 50);  // 20 ms reads at real-time rate
  for (let i = 0; i < data.length; i += step) {
    for (const p of ts2.push(data.subarray(i, i + step))) gate.offer(dest, p, cap, ts2);
    dest.tick();
  }
  dest.flush();
  // a continuation finishing an admitted frame may go over by at most one PES
  let maxPes = 0, run = 0;
  for (const p of pieces) { run = p.start ? p.buf.length : run + p.buf.length; maxPes = Math.max(maxPes, run); }
  ok('queue stays under the byte limit (+ at most one frame)', dest.peak <= cap + maxPes, `peak=${dest.peak} cap=${cap} pes=${maxPes}`);
  ok('slow destination drops (counted)', gate.drops > 0 && gate.droppedBytes > 0, `drops=${gate.drops} dropped=${gate.droppedBytes}`);
  const out = Buffer.concat(dest.out);
  // every resume (and the start) begins with PAT, PMT, then a video keyframe
  const resumes = [];
  for (const b of dest.out) if (pidOf(b, 0) === 0 && b.length > 2 * TS && pidOf(b, TS) === pidOf(ts2.tables[1], 0) && isKey(b, 2 * TS)) resumes.push(b);
  ok('every resume starts with PAT + PMT + keyframe', resumes.length === gate.drops + (gate.dropping ? 0 : 1), `resumes=${resumes.length} drops=${gate.drops}`);
  const outFile = path.join(S, 'outgate-out.ts');
  fs.writeFileSync(outFile, out);
  const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', outFile, '-f', 'null', '-'], { encoding: 'utf8' });
  ok('dropped stream decodes without errors (no broken GOPs)', dec.status === 0 && !dec.stderr.trim(), dec.stderr.trim().split('\n').slice(0, 3).join(' | '));
  ok('still delivers most of what the link can carry', out.length > data.length * 0.4, `${out.length} of ${data.length}`);

  // a fast destination gets everything unchanged
  const ts3 = new TsChunker(), fast = new OutGate(false), all = [];
  const sink = { writableLength: 0, write(b) { all.push(b); } };
  for (let i = 0; i < data.length; i += 5000) for (const p of ts3.push(data.subarray(i, i + 5000))) fast.offer(sink, p, cap, ts3);
  ok('fast destination: byte-identical, no drops', Buffer.concat(all).equals(data.subarray(0, data.length - data.length % TS)) && fast.drops === 0);

  console.log(results.join('\n'));
  process.exit(0);
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.stack); process.exit(1); });
