// Backlog control for slow outputs of an encoded MPEG-TS stream (destination ffmpeg / vertical encoder / transcoder).
// Node buffers stdin.write() without limit, so a slow RTMP/SRT link would queue minutes of video. Encoded video
// cannot be thinned arbitrarily (a missing piece of a GOP = macroblocking / decoder reset), so over the limit an
// output drops whole chunks until a chunk that starts a video keyframe (TS packet of the video PID with
// payload_unit_start + adaptation field random_access_indicator), and resumes only once its backlog is below half
// the limit — with the latest PAT + PMT in front so the decoder can join cleanly.
// Same rule as the desktop gateway (desktop/gateway/src/lib.rs `OutGate`, lanview.rs `TsChunker`).
const TS = 188;
// MPEG-1/2 video, MPEG-4 part 2, H.264, HEVC
const VIDEO_TYPES = new Set([0x01, 0x02, 0x10, 0x1b, 0x24]);
const BACKLOG_SECS = 3;
const BACKLOG_MIN = 1 << 20;

// Bytes of encoded output (video + ~160 kbps audio/overhead) an output may lag behind.
const backlogCap = kbps => Math.max(BACKLOG_MIN, Math.round((kbps + 160) * 1000 / 8 * BACKLOG_SECS));

// Re-cuts pipe reads into whole-packet chunks and starts a new chunk at every PES start. ffmpeg's muxer writes each
// PES contiguously, so a chunk holds whole audio / video frames: dropping whole chunks never leaves a truncated frame.
// push(buf) → [{ buf, key, start }]: key = begins a video keyframe; start = begins a PES / PSI section (a safe place to
// start dropping). A chunk also ends where a read ends (no added latency); the next one then continues that PES.
// Remembers PAT / PMT / video PID.
class TsChunker {
  constructor() {
    this.rest = null;
    this.pat = null;
    this.pmt = null;
    this.pmtPid = -1;
    this.videoPid = -1;
  }

  get hasVideo() { return this.videoPid >= 0; }
  get tables() { return this.pat && this.pmt ? [this.pat, this.pmt] : null; }

  // Packet at offset o of b: 0 = continuation, 1 = PES / section start, 2 = video keyframe start. Updates PAT / PMT.
  inspect(b, o) {
    const pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2];
    const pusi = (b[o + 1] & 0x40) !== 0;
    const hasAf = (b[o + 3] & 0x20) !== 0;
    const hasPayload = (b[o + 3] & 0x10) !== 0;
    const start = hasAf ? 5 + b[o + 4] : 4;
    if (!pusi || !hasPayload || start >= TS) return 0;
    if (pid === 0 || pid === this.pmtPid) {
      const t = start + 1 + b[o + start];
      if (t + 12 > TS) return 1;
      const len = ((b[o + t + 1] & 0x0f) << 8) | b[o + t + 2];
      const end = Math.min(t + 3 + len - 4, TS);
      if (pid === 0) {
        this.pat = Buffer.from(b.subarray(o, o + TS));
        for (let k = t + 8; k + 4 <= end; k += 4) {
          if (((b[o + k] << 8) | b[o + k + 1]) !== 0) { this.pmtPid = ((b[o + k + 2] & 0x1f) << 8) | b[o + k + 3]; break; }
        }
      } else {
        this.pmt = Buffer.from(b.subarray(o, o + TS));
        const info = ((b[o + t + 10] & 0x0f) << 8) | b[o + t + 11];
        for (let k = t + 12 + info; k + 5 <= end; k += 5 + (((b[o + k + 3] & 0x0f) << 8) | b[o + k + 4])) {
          if (VIDEO_TYPES.has(b[o + k]) && this.videoPid < 0) this.videoPid = ((b[o + k + 1] & 0x1f) << 8) | b[o + k + 2];
        }
      }
      return 1;
    }
    return pid === this.videoPid && hasAf && b[o + 4] > 0 && (b[o + 5] & 0x40) !== 0 ? 2 : 1;
  }

  push(data) {
    const b = this.rest ? Buffer.concat([this.rest, data]) : data;
    const out = [];
    let from = 0, key = false, start = false, i = 0;
    const flush = to => { if (to > from) out.push({ buf: b.subarray(from, to), key, start }); from = to; };
    while (i + TS <= b.length) {
      if (b[i] !== 0x47) { flush(i); i++; from = i; continue; }
      const kind = this.inspect(b, i);
      if (kind) flush(i);
      if (i === from) { key = kind === 2; start = kind > 0; }
      i += TS;
    }
    flush(i);
    this.rest = i < b.length ? Buffer.from(b.subarray(i)) : null;
    return out;
  }
}

class OutGate {
  // starting = a new output joining mid-stream: begin at a keyframe (not counted as a drop)
  constructor(starting = false) {
    this.dropping = starting;
    this.starting = starting;
    this.drops = 0;
    this.droppedBytes = 0;
  }

  // What to write for this chunk (null = drop). queued = bytes already waiting for the output.
  admit(buf, key, queued, cap, ts, start = true) {
    if (this.dropping) {
      // no video PID known (not TS / tables not seen yet) → no keyframes to wait for
      if (!(key || !ts.hasVideo) || queued > cap / 2) {
        if (!this.starting) this.droppedBytes += buf.length;
        return null;
      }
      this.dropping = false;
      this.starting = false;
      const tables = key && ts.tables;
      return tables ? Buffer.concat([tables[0], tables[1], buf]) : buf;
    }
    // start dropping only where a PES begins (a continuation finishes its frame: over by ≤ 1 PES)
    if (queued + buf.length > cap && (start || !ts.hasVideo)) {
      this.dropping = true;
      this.drops++;
      this.droppedBytes += buf.length;
      return null;
    }
    return buf;
  }

  // Write a chunk to a writable (child stdin) under the limit; returns bytes written (0 = dropped).
  offer(stream, piece, cap, ts) {
    const out = this.admit(piece.buf, piece.key, stream.writableLength, cap, ts, piece.start);
    if (!out) return 0;
    stream.write(out);
    return out.length;
  }
}

module.exports = { TS, TsChunker, OutGate, backlogCap };
