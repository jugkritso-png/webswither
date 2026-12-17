// ทดสอบ libomt บน Android: ส่งภาพ BGRA ผ่าน OMT sender แล้วรับกลับด้วย receiver ในเครื่องเดียวกัน (loopback)
// ไม่ใช้ discovery: ต่อตรงที่ omt://127.0.0.1:<port>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <dlfcn.h>
#include "libomt.h"

// โหลด libomt.so ด้วย dlopen แบบเดียวกับที่ gateway ของแอปทำ (libloading)
#define FN(ret, name, args) static ret (*p_##name) args;
FN(void, omt_setloggingcallback, (OMTLoggingCallback))
FN(omt_send_t *, omt_send_create, (const char *, OMTQuality))
FN(int, omt_send_getaddress, (omt_send_t *, char *, int))
FN(omt_receive_t *, omt_receive_create, (const char *, OMTFrameType, OMTPreferredVideoFormat, OMTReceiveFlags))
FN(int, omt_send, (omt_send_t *, OMTMediaFrame *))
FN(OMTMediaFrame *, omt_receive, (omt_receive_t *, OMTFrameType, int))
FN(void, omt_send_getvideostatistics, (omt_send_t *, OMTStatistics *))
FN(int, omt_send_connections, (omt_send_t *))
FN(void, omt_receive_destroy, (omt_receive_t *))
FN(void, omt_send_destroy, (omt_send_t *))
FN(void, omt_shutdown, (void))
#define LOAD(name) if (!(p_##name = dlsym(h, #name))) { printf("FAIL: missing %s\n", #name); return 4; }

#define W 1280
#define H 720
#define WANT 30

static double now_ms(void) {
  struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
}
static void logcb(const char *m) { printf("[omt] %s\n", m); fflush(stdout); }

int main(void) {
  setvbuf(stdout, NULL, _IONBF, 0);
  double tl = now_ms();
  void *h = dlopen("libomt.so", RTLD_NOW);
  if (!h) { printf("FAIL: dlopen: %s\n", dlerror()); return 5; }
  printf("dlopen libomt.so: %.0f ms\n", now_ms() - tl);
  LOAD(omt_setloggingcallback) LOAD(omt_send_create) LOAD(omt_send_getaddress) LOAD(omt_receive_create)
  LOAD(omt_send) LOAD(omt_receive) LOAD(omt_send_getvideostatistics) LOAD(omt_send_connections)
  LOAD(omt_receive_destroy) LOAD(omt_send_destroy) LOAD(omt_shutdown)
  p_omt_setloggingcallback(logcb);
  double t0 = now_ms();
  omt_send_t *snd = p_omt_send_create("WebMix OMT test", OMTQuality_Default);
  printf("send_create: %p (%.0f ms)\n", (void *)snd, now_ms() - t0);
  if (!snd) { printf("FAIL: send_create returned NULL\n"); return 2; }

  char addr[1024] = {0};
  p_omt_send_getaddress(snd, addr, sizeof addr);
  printf("sender address: %s\n", addr);
  // libomt ที่สร้างด้วย build-omt.sh มี webmix_omt_send_geturl (omt://เครื่อง:พอร์ต)
  int (*geturl)(omt_send_t *, char *, int) = dlsym(h, "webmix_omt_send_geturl");
  if (!geturl) { printf("FAIL: missing webmix_omt_send_geturl\n"); return 4; }
  geturl(snd, addr, sizeof addr);
  printf("sender url: %s\n", addr);
  const char *colon = strrchr(addr, ':');
  int port = colon ? atoi(colon + 1) : 6400;
  char url[128];
  snprintf(url, sizeof url, "omt://127.0.0.1:%d", port);
  printf("receiver connects to: %s\n", url);

  omt_receive_t *rcv = p_omt_receive_create(url, OMTFrameType_Video, OMTPreferredVideoFormat_BGRA, OMTReceiveFlags_None);
  printf("receive_create: %p\n", (void *)rcv);
  if (!rcv) { printf("FAIL: receive_create returned NULL\n"); return 3; }

  unsigned char *buf = malloc(W * H * 4);
  OMTMediaFrame f; memset(&f, 0, sizeof f);
  f.Type = OMTFrameType_Video; f.Codec = OMTCodec_BGRA;
  f.Width = W; f.Height = H; f.Stride = W * 4;
  f.FrameRateN = 30; f.FrameRateD = 1; f.AspectRatio = 16.0f / 9.0f;
  f.ColorSpace = OMTColorSpace_BT709; f.Timestamp = -1;
  f.Data = buf; f.DataLength = W * H * 4;

  int got = 0, sent = 0, bad = 0;
  double sendMs = 0, deadline = now_ms() + 20000;
  while (got < WANT && now_ms() < deadline) {
    // สีเปลี่ยนทุกเฟรม: ครึ่งซ้ายแดง ครึ่งขวาน้ำเงิน ความสว่างตาม sent
    unsigned char lv = (unsigned char)(80 + (sent * 5) % 150);
    for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) {
      unsigned char *p = buf + (y * W + x) * 4;
      if (x < W / 2) { p[0] = 0; p[1] = 0; p[2] = lv; } else { p[0] = lv; p[1] = 0; p[2] = 0; }
      p[3] = 255;
    }
    double s = now_ms();
    p_omt_send(snd, &f);
    sendMs += now_ms() - s; sent++;
    OMTMediaFrame *r = p_omt_receive(rcv, OMTFrameType_Video, 100);
    if (r && r->Type == OMTFrameType_Video) {
      got++;
      unsigned char *d = r->Data;
      unsigned char *L = d + (H / 2 * r->Stride) + (W / 4) * 4;
      unsigned char *R = d + (H / 2 * r->Stride) + (3 * W / 4) * 4;
      int ok = r->Width == W && r->Height == H && L[2] > L[0] + 40 && R[0] > R[2] + 40;
      if (!ok) bad++;
      if (got <= 3 || !ok)
        printf("frame %d: %dx%d codec=%08x stride=%d left BGR=%d,%d,%d right BGR=%d,%d,%d %s\n",
               got, r->Width, r->Height, r->Codec, r->Stride, L[0], L[1], L[2], R[0], R[1], R[2], ok ? "ok" : "BAD");
    }
  }
  OMTStatistics vs; memset(&vs, 0, sizeof vs);
  p_omt_send_getvideostatistics(snd, &vs);
  printf("sent=%d received=%d bad=%d connections=%d avg omt_send=%.1f ms sender codec time=%lld bytes sent=%lld\n",
         sent, got, bad, p_omt_send_connections(snd), sent ? sendMs / sent : 0,
         (long long)vs.CodecTime, (long long)vs.BytesSent);
  p_omt_receive_destroy(rcv);
  p_omt_send_destroy(snd);
  p_omt_shutdown();
  if (got >= WANT && bad == 0) { printf("PASS\n"); return 0; }
  printf("FAIL\n");
  return 1;
}
