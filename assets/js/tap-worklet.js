/* WebMix — ส่งเสียงออก NDI / OMT (AudioWorklet): รวบรวมทีละ 1024 เฟรม สลับช่องซ้าย-ขวา แล้วส่งให้เธรดหลัก
   แทน ScriptProcessor ที่ทำงานบนเธรดหลัก (สะดุดเมื่อหน้าจอวาดหนัก) */
class OutTap extends AudioWorkletProcessor {
  constructor() { super(); this.n = 1024; this.buf = new Float32Array(this.n * 2); this.i = 0; }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length) return true;
    const L = inp[0], R = inp.length > 1 ? inp[1] : inp[0];
    for (let k = 0; k < L.length; k++) {
      this.buf[2 * this.i] = L[k]; this.buf[2 * this.i + 1] = R[k];
      if (++this.i === this.n) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(this.n * 2); this.i = 0; }
    }
    return true;
  }
}
registerProcessor('webmix-out-tap', OutTap);
