// WebMix CYD — บอร์ด ESP32-2432S028 เป็นอุปกรณ์ของ WebMix Pro ผ่าน Wi-Fi
//   ไฟ Tally · แผงปุ่มสลับภาพ · จอสถานะ · รีโมตเสียง (เลือกโหมดจากแอป หรือที่บอร์ด)
//
// ทางเชื่อม: บอร์ด ⇄ TCP (JSON ทีละบรรทัด) ⇄ Gateway ในแอปเดสก์ท็อป ⇄ หน้า WebMix (assets/js/hwlink.js)
//   หาเครื่อง: broadcast UDP "WEBMIX-HW?" พอร์ต 8110 → "WEBMIX-HW <พอร์ต TCP>"
//   จับคู่:   ขึ้นรหัส 4 หลักบนจอ → ผู้ใช้กด "จับคู่" ในแอป → ได้รหัสลับเก็บใน NVS
//   ตัวหนังสือ: แอปวาดเป็นบิตแมปขาวดำมาให้ (บอร์ดไม่มีฟอนต์ไทย)
//
// รหัส Wi-Fi ไม่อยู่ในโค้ด: ครั้งแรก (หรือแตะจอค้างตอนเปิดเครื่อง) บอร์ดเปิด Wi-Fi "WebMix-CYD-xxxx"
// (รหัสผ่านสุ่มต่อบอร์ด เก็บใน NVS) จอขึ้น QR 2 อัน: สแกนต่อ Wi-Fi ของบอร์ด · สแกนเปิดหน้าตั้งค่า
// แล้วผู้ใช้เลือกเครือข่ายของตัวเองในหน้านั้น (WiFiManager)

#include <Arduino.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <SPI.h>
#include <TFT_eSPI.h>
#include <WiFi.h>
#include <WiFiManager.h>
#include <WiFiUdp.h>
#include <XPT2046_Touchscreen.h>
#include <esp_random.h>
#include <mbedtls/base64.h>

#include "qrcodegen.h"

#include <map>
#include <vector>

#ifndef FW_VERSION
#define FW_VERSION "1.0.0"
#endif

// ---------------- ขาของบอร์ด ----------------
static const int PIN_T_CLK = 25, PIN_T_MISO = 39, PIN_T_MOSI = 32, PIN_T_CS = 33, PIN_T_IRQ = 36;
static const int PIN_LED_R = 4, PIN_LED_G = 16, PIN_LED_B = 17;  // ติดเมื่อ LOW
static const int PIN_BL = 21;
static const uint16_t DISCOVERY_PORT = 8110;

static const int W = 320, H = 240, N = 8;

// สี (RGB565)
static const uint16_t C_BG = 0x0000, C_PANEL = 0x18E3, C_LINE = 0x39E7, C_TEXT = 0xFFFF, C_MUTED = 0x8410;
static const uint16_t C_RED = 0xE8A4, C_RED_D = 0x7800, C_GREEN = 0x2E89, C_GREEN_D = 0x0320, C_AMBER = 0xFD20, C_BLUE = 0x2B5F, C_YELLOW = 0xFFE0;

TFT_eSPI tft;
SPIClass touchSpi(VSPI);
XPT2046_Touchscreen ts(PIN_T_CS, PIN_T_IRQ);
Preferences prefs;
WiFiClient cli;
WiFiUDP udp;

// ---------------- สถานะเครื่อง ----------------
enum Phase { P_SEARCH, P_PAIR, P_DENIED, P_RUN };
Phase phase = P_SEARCH;
String devId, devName, devKey, hostOverride, mode = "tally", pairCode, apSsid, apPass;
int bright = 80, savedBright = 80;
IPAddress hostIp;
uint16_t hostPort = 0;
uint32_t lastPing = 0, lastTry = 0, deniedAt = 0, blinkUntil = 0;
String rx;

struct Bm {
  uint16_t w = 0, h = 0;
  std::vector<uint8_t> d;
  uint32_t ver = 0;
};
std::map<String, Bm> bms;
uint32_t bmSeq = 0;

struct St {
  bool air = false, rec = false, ftb = false, tk = false;
  long ot = 0, rt = 0, ms = 0;
  int in[N] = {0}, ov[N] = {0}, pd[N] = {0}, mg[N] = {0};
  int nov = 0, npd = 0, nmg = 0, mc = 0, mr = -1, lv = -90, lt = -14;
  int lu[2] = {INT32_MIN, INT32_MIN};  // LUFS × 10 (ไม่มีค่า = INT32_MIN)
  int ch[N][2] = {{0}};
  int nch = 0;
  String tally = "off";
  int tn = 0;
} st;

// ---------------- ตัววาดแบบวาดเฉพาะส่วนที่เปลี่ยน ----------------
static const int SLOTS = 24;
uint32_t sig[SLOTS];
bool needFull = true;
int tab = 0;
bool settingsOpen = false;

void forceRedraw() { needFull = true; }
uint32_t mix(uint32_t h, uint32_t v) { return (h ^ v) * 16777619u; }
uint32_t mixs(uint32_t h, const String &s) {
  for (size_t i = 0; i < s.length(); i++) h = mix(h, (uint8_t)s[i]);
  return h;
}
bool changed(int slot, uint32_t h) {
  if (sig[slot] == h) return false;
  sig[slot] = h;
  return true;
}
uint32_t bmVer(const String &k) {
  auto it = bms.find(k);
  return it == bms.end() ? 0 : it->second.ver;
}
// วาดบิตแมปจากแอปให้อยู่กลางกรอบ (x, y, w, h)
void drawBm(const String &k, int x, int y, int w, int h, uint16_t fg) {
  auto it = bms.find(k);
  if (it == bms.end() || it->second.d.empty()) return;
  const Bm &b = it->second;
  tft.drawBitmap(x + (w - (int)b.w) / 2, y + (h - (int)b.h) / 2, b.d.data(), b.w, b.h, fg);
}
String hms(long s) {
  char buf[16];
  if (s >= 3600) snprintf(buf, sizeof buf, "%ld:%02ld:%02ld", s / 3600, (s / 60) % 60, s % 60);
  else snprintf(buf, sizeof buf, "%02ld:%02ld", s / 60, s % 60);
  return buf;
}

void led(bool r, bool g, bool b) {
  digitalWrite(PIN_LED_R, r ? LOW : HIGH);
  digitalWrite(PIN_LED_G, g ? LOW : HIGH);
  digitalWrite(PIN_LED_B, b ? LOW : HIGH);
}
void setBright(int pct) {
  bright = constrain(pct, 10, 100);
  ledcWrite(0, map(bright, 0, 100, 0, 255));
}

void center(const String &s, int y, int font, uint16_t fg, uint16_t bg) {
  tft.setTextDatum(TC_DATUM);
  tft.setTextColor(fg, bg);
  tft.drawString(s, W / 2, y, font);
}

// ---------------- หน้าจอเฉพาะช่วงเชื่อมต่อ ----------------
void screenMessage(const String &title, const String &l1, const String &l2 = "", uint16_t accent = C_BLUE) {
  tft.fillScreen(C_BG);
  tft.fillRect(0, 0, W, 34, accent);
  center("WebMix", 8, 4, C_TEXT, accent);
  center(title, 56, 4, C_TEXT, C_BG);
  center(l1, 100, 2, C_MUTED, C_BG);
  if (l2.length()) center(l2, 122, 2, C_MUTED, C_BG);
  center(String("ID ") + devId + "   v" FW_VERSION, 218, 1, C_MUTED, C_BG);
}
void screenPair() {
  tft.fillScreen(C_BG);
  tft.fillRect(0, 0, W, 34, C_AMBER);
  center("Pair with WebMix", 8, 4, C_BG, C_AMBER);
  center(pairCode, 52, 8, C_TEXT, C_BG);
  center("In WebMix: Settings > Control >", 150, 2, C_MUTED, C_BG);
  center("Touchscreen devices, check this code", 168, 2, C_MUTED, C_BG);
  center("and press Pair.", 186, 2, C_MUTED, C_BG);
  center(devName, 216, 2, C_TEXT, C_BG);
}

// ---------------- หน้าตั้ง Wi-Fi พร้อม QR ----------------
// วาด QR ในกรอบสีขาว (ขอบเงียบ 2 โมดูล) ขนาดโมดูลใหญ่สุดที่พอดี box — คืน false ถ้าสร้างไม่ได้
bool drawQr(const String &text, int x, int y, int box) {
  static uint8_t qr[qrcodegen_BUFFER_LEN_FOR_VERSION(8)], tmp[qrcodegen_BUFFER_LEN_FOR_VERSION(8)];
  if (!qrcodegen_encodeText(text.c_str(), tmp, qr, qrcodegen_Ecc_LOW, 1, 8, qrcodegen_Mask_AUTO, true)) return false;
  int n = qrcodegen_getSize(qr), m = box / (n + 4);
  if (m < 1) return false;
  int side = m * (n + 4), ox = x + (box - side) / 2, oy = y + (box - side) / 2;
  tft.fillRect(ox, oy, side, side, C_TEXT);
  for (int r = 0; r < n; r++)
    for (int c = 0; c < n; c++)
      if (qrcodegen_getModule(qr, c, r)) tft.fillRect(ox + (c + 2) * m, oy + (r + 2) * m, m, m, C_BG);
  return true;
}
// ข้อความใน QR แบบ WIFI: ต้อง escape \ ; , : "
String qrEsc(const String &s) {
  String o;
  for (size_t i = 0; i < s.length(); i++) {
    char c = s[i];
    if (c == '\\' || c == ';' || c == ',' || c == ':' || c == '"') o += '\\';
    o += c;
  }
  return o;
}
void screenWifiSetup() {
  tft.fillScreen(C_BG);
  tft.fillRect(0, 0, W, 26, C_AMBER);
  center("Wi-Fi setup  -  scan with your phone", 5, 2, C_BG, C_AMBER);
  const int box = 140, y = 30, xl = 12, xr = W - 12 - box;
  drawQr("WIFI:T:WPA;S:" + qrEsc(apSsid) + ";P:" + qrEsc(apPass) + ";;", xl, y, box);
  drawQr("http://" + WiFi.softAPIP().toString(), xr, y, box);
  tft.setTextDatum(TC_DATUM);
  tft.setTextColor(C_TEXT, C_BG);
  tft.drawString("1. Join board Wi-Fi", xl + box / 2, y + box + 2, 2);
  tft.drawString("2. Choose your Wi-Fi", xr + box / 2, y + box + 2, 2);
  tft.setTextDatum(TL_DATUM);
  tft.setTextColor(C_MUTED, C_BG);
  tft.drawString("Wi-Fi", 12, 192, 2);
  tft.drawString("Password", 12, 209, 2);
  tft.drawString("Setup page", 12, 226, 1);
  tft.setTextColor(C_TEXT, C_BG);
  tft.drawString(apSsid, 90, 192, 2);
  tft.drawString(apPass, 90, 209, 2);
  tft.drawString("http://" + WiFi.softAPIP().toString(), 90, 226, 1);
}

// ---------------- โหมด Tally ----------------
void drawTally() {
  uint16_t bg = st.tally == "pgm" ? 0xC000 : st.tally == "pvw" ? C_GREEN_D : C_PANEL;
  bool flash = blinkUntil > millis() && (millis() / 250) % 2;
  if (changed(0, mix(mixs(mix(st.tn, bmVer("tn")), st.tally), flash))) {
    tft.fillScreen(flash ? C_TEXT : bg);
    if (st.tn > 0) center(String(st.tn), 14, 8, C_TEXT, bg);
    else center("-", 14, 8, C_MUTED, bg);
    drawBm("tn", 10, 102, 300, 56, C_TEXT);
    center(st.tally == "pgm" ? "PROGRAM" : st.tally == "pvw" ? "PREVIEW" : "", 162, 4, C_TEXT, bg);
    sig[1] = sig[2] = 0;
  }
  if (changed(1, mix(mix(st.air, st.air ? st.ot : 0), st.rec))) {
    tft.fillRect(W - 112, 2, 110, 18, bg);
    tft.setTextDatum(TR_DATUM);
    tft.setTextColor(C_TEXT, bg);
    String s = st.air ? "ON AIR " + hms(st.ot) : st.rec ? "REC" : "";
    tft.drawString(s, W - 6, 4, 2);
  }
  bool hasMsg = st.ms > 0 && bmVer("msg");
  if (changed(2, mix(mix(st.ms, bmVer("msg")), hasMsg))) {
    tft.fillRect(0, 190, W, 50, hasMsg ? C_YELLOW : bg);
    if (hasMsg) drawBm("msg", 10, 191, 300, 48, C_BG);
  }
  if (st.tally == "pgm") led(true, false, false);
  else if (st.tally == "pvw") led(false, true, false);
  else led(false, false, false);
}

// ---------------- โหมดจอสถานะ ----------------
uint16_t luColor(int v) {
  if (v == INT32_MIN) return C_MUTED;
  int d = abs(v - st.lt * 10);
  return d <= 10 ? C_GREEN : d <= 30 ? C_AMBER : C_RED;
}
String luText(int v) {
  if (v == INT32_MIN) return "--.-";
  char b[12];
  snprintf(b, sizeof b, "%.1f", v / 10.0);
  return b;
}
void drawStatus() {
  if (changed(0, mix(st.air, st.air ? st.ot : 0))) {
    uint16_t c = st.air ? 0xC000 : C_PANEL;
    tft.fillRect(0, 0, W, 44, c);
    tft.setTextDatum(ML_DATUM);
    tft.setTextColor(C_TEXT, c);
    tft.drawString(st.air ? "ON AIR" : "OFF AIR", 10, 23, 4);
    tft.setTextDatum(MR_DATUM);
    if (st.air) tft.drawString(hms(st.ot), W - 10, 23, 4);
  }
  if (changed(1, mix(st.rec, st.rec ? st.rt : 0))) {
    tft.fillRect(0, 46, W, 32, C_BG);
    tft.fillCircle(18, 62, 7, st.rec ? C_RED : C_LINE);
    tft.setTextDatum(ML_DATUM);
    tft.setTextColor(st.rec ? C_TEXT : C_MUTED, C_BG);
    tft.drawString(st.rec ? "REC " + hms(st.rt) : "Not recording", 32, 62, 4);
  }
  if (changed(2, mix(mix(mix(st.lu[0], st.lu[1]), st.lt), 7))) {
    tft.fillRect(0, 80, W, 98, C_BG);
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(C_MUTED, C_BG);
    tft.drawString("LUFS short", 80, 84, 2);
    tft.drawString("LUFS integrated", 240, 84, 2);
    tft.setTextColor(luColor(st.lu[0]), C_BG);
    tft.drawString(luText(st.lu[0]), 80, 104, 6);
    tft.setTextColor(luColor(st.lu[1]), C_BG);
    tft.drawString(luText(st.lu[1]), 240, 104, 6);
    tft.setTextColor(C_MUTED, C_BG);
    tft.drawString("target " + String(st.lt), W / 2, 160, 2);
  }
  if (changed(3, st.lv)) {
    int w = map(constrain(st.lv, -60, 0), -60, 0, 0, W - 20);
    tft.fillRect(10, 180, W - 20, 8, C_PANEL);
    tft.fillRect(10, 180, w, 8, st.lv > -6 ? C_RED : st.lv > -18 ? C_AMBER : C_GREEN);
  }
  bool hasMsg = st.ms > 0 && bmVer("msg");
  if (changed(4, mix(mix(st.ms, bmVer("msg")), hasMsg))) {
    tft.fillRect(0, 192, W, 48, hasMsg ? C_YELLOW : C_BG);
    if (hasMsg) drawBm("msg", 10, 192, 300, 48, C_BG);
  }
  led(st.air, false, false);
}

// ---------------- แผงปุ่ม (โหมดแผงสลับภาพ / รีโมตเสียง) ----------------
const int GX = 1, GY = 30, BW = 78, BH = 68, GAP = 2;
void btnRect(int k, int &x, int &y) {
  x = GX + (k % 4) * (BW + GAP);
  y = GY + (k / 4) * (BH + 4);
}
void drawTabs(const char *const names[], int n) {
  uint32_t h = mix(mix(mix(tab, st.air), st.rec), n);
  if (!changed(0, h)) return;
  tft.fillRect(0, 0, W, 26, C_BG);
  for (int i = 0; i < n; i++) {
    bool on = i == tab;
    tft.fillRoundRect(i * 80 + 1, 1, 78, 24, 4, on ? C_BLUE : C_PANEL);
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(on ? C_TEXT : C_MUTED, on ? C_BLUE : C_PANEL);
    tft.drawString(names[i], i * 80 + 40, 13, 2);
  }
  tft.fillCircle(256, 13, 5, st.air ? C_RED : C_LINE);
  tft.fillCircle(290, 13, 5, st.rec ? C_RED : C_LINE);
  tft.setTextColor(C_MUTED, C_BG);
  tft.setTextDatum(ML_DATUM);
  tft.drawString("AIR", 263, 13, 1);
  tft.drawString("REC", 297, 13, 1);
}
void drawButton(int slot, int k, uint16_t bg, uint16_t fg, const String &bmKey, int bmH, const String &small, uint32_t extra) {
  if (!changed(slot, mix(mix(mix(bg, fg), bmVer(bmKey)), mixs(extra, small)))) return;
  int x, y;
  btnRect(k, x, y);
  tft.fillRoundRect(x, y, BW, BH, 6, bg);
  tft.setTextDatum(TL_DATUM);
  tft.setTextColor(fg, bg);
  tft.drawString(String(k + 1), x + 5, y + 3, 2);
  if (small.length()) {
    tft.setTextDatum(TR_DATUM);
    tft.drawString(small, x + BW - 5, y + 3, 1);
  }
  drawBm(bmKey, x + 1, y + (bmH > 20 ? 24 : 20), BW - 2, bmH, fg);
}
void drawWide(int slot, int k, int count, const char *label, uint16_t bg, uint32_t extra) {
  if (!changed(slot, mix(mix(bg, extra), k))) return;
  int w = (W - 2 - (count - 1) * GAP) / count, x = 1 + k * (w + GAP);
  tft.fillRoundRect(x, 178, w, 60, 6, bg);
  tft.setTextDatum(MC_DATUM);
  tft.setTextColor(C_TEXT, bg);
  tft.drawString(label, x + w / 2, 208, 4);
}

static const char *const CTL_TABS[] = {"CAM", "OVERLAY", "MACRO"};
static const char *const AUD_TABS[] = {"MUTE", "GROUP", "PADS"};

void drawControl() {
  drawTabs(CTL_TABS, 3);
  for (int k = 0; k < N; k++) {
    if (tab == 0) {
      int s = st.in[k];
      uint16_t bg = s == 3 ? 0xC000 : s == 2 ? C_GREEN_D : s == 1 ? C_PANEL : C_BG;
      drawButton(1 + k, k, bg, s ? C_TEXT : C_LINE, "in" + String(k), 36, s == 3 ? "PGM" : s == 2 ? "PVW" : "", 100 + tab);
    } else if (tab == 1) {
      bool has = bmVer("ov" + String(k)) && k < st.nov;
      bool on = k < st.nov && st.ov[k];
      drawButton(1 + k, k, on ? C_AMBER : has ? C_PANEL : C_BG, on ? C_BG : has ? C_TEXT : C_LINE, "ov" + String(k), 36, on ? "ON" : "", 200 + tab);
    } else {
      bool has = k < st.mc, run = st.mr == k;
      drawButton(1 + k, k, run ? C_BLUE : has ? C_PANEL : C_BG, has ? C_TEXT : C_LINE, "mc" + String(k), 36, run ? "RUN" : "", 300 + tab);
    }
  }
  drawWide(9, 0, 4, "CUT", 0xC000, 0);
  drawWide(10, 1, 4, "AUTO", 0xB3A0, 0);
  drawWide(11, 2, 4, "FTB", st.ftb ? C_RED : C_PANEL, st.ftb);
  drawWide(12, 3, 4, st.rec ? "STOP" : "REC", st.rec ? C_RED : C_PANEL, st.rec);
  led(st.air, false, false);
}

void drawAudio() {
  drawTabs(AUD_TABS, 3);
  for (int k = 0; k < N; k++) {
    int x, y;
    btnRect(k, x, y);
    if (tab == 0) {
      bool has = k < st.nch, muted = has && st.ch[k][0];
      drawButton(1 + k, k, muted ? 0xC000 : has ? C_PANEL : C_BG, has ? C_TEXT : C_LINE, "ch" + String(k), 18, muted ? "MUTE" : "", 400);
      // มิเตอร์ของช่อง: วาดใหม่ทุกครั้งที่ระดับเปลี่ยน
      int lv = has ? st.ch[k][1] : -90;
      if (changed(13 + k, mix(mix(lv, muted), sig[1 + k]))) {
        uint16_t base = muted ? 0xC000 : has ? C_PANEL : C_BG;
        tft.fillRect(x + 6, y + BH - 16, BW - 12, 8, base == C_BG ? C_BG : 0x0841);
        if (has) {
          int w = map(constrain(lv, -60, 0), -60, 0, 0, BW - 12);
          tft.fillRect(x + 6, y + BH - 16, w, 8, muted ? C_MUTED : lv > -6 ? C_RED : lv > -18 ? C_AMBER : C_GREEN);
        }
      }
    } else if (tab == 1) {
      bool has = k < st.nmg, on = has && st.mg[k];
      drawButton(1 + k, k, on ? 0xC000 : has ? C_PANEL : C_BG, has ? C_TEXT : C_LINE, "mg" + String(k), 18, on ? "MUTE" : "", 500);
    } else {
      int p = k < st.npd ? st.pd[k] : 0;
      drawButton(1 + k, k, p == 2 ? C_GREEN_D : p ? C_PANEL : C_BG, p ? C_TEXT : C_LINE, "pd" + String(k), 18, p == 2 ? "PLAY" : "", 600);
    }
  }
  drawWide(9, 0, 1, st.tk ? "TALKING..." : "HOLD TO TALK", st.tk ? C_AMBER : C_BLUE, st.tk);
  led(st.air, false, st.tk);
}

// ---------------- หน้าตั้งค่าบนบอร์ด (แตะค้าง 3 วินาที) ----------------
static const char *const MODES[] = {"tally", "control", "status", "audio"};
static const char *const MODE_NAMES[] = {"Tally light", "Switcher panel", "Status screen", "Audio remote"};
int modeIndex() {
  for (int i = 0; i < 4; i++)
    if (mode == MODES[i]) return i;
  return 0;
}
void drawSettings() {
  if (!changed(0, mix(mixs(mixs(1234, mode), WiFi.localIP().toString()), bright))) return;
  tft.fillScreen(C_BG);
  tft.fillRect(0, 0, W, 30, C_PANEL);
  tft.setTextDatum(ML_DATUM);
  tft.setTextColor(C_TEXT, C_PANEL);
  tft.drawString("Device settings", 10, 15, 2);
  tft.setTextColor(C_MUTED, C_BG);
  tft.drawString(devName + "  (" + devId + ")", 10, 42, 2);
  tft.drawString("IP " + WiFi.localIP().toString() + "  WebMix " + (hostPort ? hostIp.toString() + ":" + hostPort : String("-")), 10, 60, 1);
  const char *labels[] = {"MODE", "BRIGHT", "UNPAIR", "WI-FI", "BACK"};
  String vals[] = {MODE_NAMES[modeIndex()], String(bright) + "%", devKey.length() ? "paired" : "-", WiFi.SSID(), ""};
  for (int i = 0; i < 5; i++) {
    int y = 76 + i * 32;
    tft.fillRoundRect(6, y, W - 12, 28, 5, i == 4 ? C_BLUE : C_PANEL);
    tft.setTextDatum(ML_DATUM);
    tft.setTextColor(C_TEXT, i == 4 ? C_BLUE : C_PANEL);
    tft.drawString(labels[i], 16, y + 14, 2);
    tft.setTextDatum(MR_DATUM);
    tft.drawString(vals[i], W - 16, y + 14, 2);
  }
}

void draw() {
  // ช่วงหาเครื่อง / จับคู่ ใช้หน้าจอเฉพาะ (screenMessage / screenPair) — ไม่ล้างจอทับ
  if (!settingsOpen && phase != P_RUN) return;
  if (needFull) {
    for (auto &s : sig) s = 0xFFFFFFFF;
    tft.fillScreen(C_BG);
    needFull = false;
  }
  if (settingsOpen) { drawSettings(); return; }
  if (mode == "tally") drawTally();
  else if (mode == "status") drawStatus();
  else if (mode == "control") drawControl();
  else drawAudio();
  if (blinkUntil) {
    bool on = blinkUntil > millis() && (millis() / 250) % 2;
    tft.drawRect(0, 0, W, H, on ? C_TEXT : C_BG);
    tft.drawRect(1, 1, W - 2, H - 2, on ? C_TEXT : C_BG);
    led(false, false, on);
    if (blinkUntil <= millis()) { blinkUntil = 0; forceRedraw(); }
  }
}

// ---------------- ส่ง / รับข้อความ ----------------
void send(JsonDocument &doc) {
  if (!cli.connected()) return;
  String s;
  serializeJson(doc, s);
  s += '\n';
  cli.print(s);
}
void sendCmd(const char *c, int n = -1, int v = -1) {
  JsonDocument d;
  d["t"] = "cmd";
  d["c"] = c;
  if (n >= 0) d["n"] = n;
  if (v >= 0) d["v"] = v;
  send(d);
}
void sendHello() {
  JsonDocument d;
  d["t"] = "hello";
  d["id"] = devId;
  d["name"] = devName;
  d["fw"] = FW_VERSION;
  d["board"] = "ESP32-2432S028";
  if (devKey.length()) d["key"] = devKey;
  send(d);
}

void readArr(JsonVariant a, int *out, int &count) {
  count = 0;
  if (!a.is<JsonArray>()) return;
  for (JsonVariant v : a.as<JsonArray>()) {
    if (count >= N) break;
    out[count++] = v.as<int>();
  }
}

String str(JsonVariantConst v, const String &def) { return v.is<const char *>() ? String(v.as<const char *>()) : def; }

void handle(const String &line) {
  JsonDocument doc;
  if (deserializeJson(doc, line)) return;
  String t = str(doc["t"], "");
  if (t == "pair") {
    phase = P_PAIR;
    pairCode = str(doc["code"], "----");
    screenPair();
  } else if (t == "welcome" || t == "cfg") {
    if (t == "welcome") {
      String k = str(doc["key"], "");
      if (k.length() >= 16 && k != devKey) { devKey = k; prefs.putString("key", devKey); }
    }
    String m = str(doc["mode"], mode);
    if (m != mode) { mode = m; tab = 0; prefs.putString("mode", mode); }
    String nm = str(doc["name"], devName);
    if (nm.length() && nm != devName) { devName = nm.substring(0, 24); prefs.putString("name", devName); }
    setBright(doc["bright"] | bright);
    phase = P_RUN;
    forceRedraw();
  } else if (t == "deny") {
    phase = P_DENIED;
    deniedAt = millis();
    screenMessage("Not allowed", "WebMix rejected this board.", "Retrying in 30 s", C_RED);
  } else if (t == "forget") {
    devKey = "";
    prefs.remove("key");
    phase = P_SEARCH;
    screenMessage("Removed", "This board was removed in WebMix.", "It will ask to pair again.", C_AMBER);
  } else if (t == "blink") {
    blinkUntil = millis() + 3000;
  } else if (t == "bm") {
    String k = str(doc["k"], "");
    int w = doc["w"] | 0, h = doc["h"] | 0;
    const char *d = doc["d"] | "";
    if (!k.length() || w <= 0 || h <= 0 || w > W || h > H) return;
    size_t need = ((w + 7) / 8) * h, olen = 0;
    Bm &b = bms[k];
    b.w = w;
    b.h = h;
    b.d.assign(need + 4, 0);
    if (mbedtls_base64_decode(b.d.data(), b.d.size(), &olen, (const unsigned char *)d, strlen(d)) != 0 || olen < need) b.d.assign(need, 0);
    b.d.resize(need);
    b.ver = ++bmSeq;
  } else if (t == "st") {
    st.air = doc["air"] | false;
    st.ot = doc["ot"] | 0;
    st.rec = doc["rec"] | false;
    st.rt = doc["rt"] | 0;
    st.ftb = doc["ftb"] | false;
    st.tk = doc["tk"] | false;
    st.ms = doc["ms"] | 0;
    st.mc = doc["mc"] | 0;
    st.mr = doc["mr"] | -1;
    st.lv = doc["lv"] | -90;
    st.lt = doc["lt"] | -14;
    for (int i = 0; i < 2; i++) st.lu[i] = doc["lu"][i].isNull() ? INT32_MIN : doc["lu"][i].as<int>();
    int n;
    readArr(doc["in"], st.in, n);
    readArr(doc["ov"], st.ov, st.nov);
    readArr(doc["pd"], st.pd, st.npd);
    readArr(doc["mg"], st.mg, st.nmg);
    st.nch = 0;
    if (doc["ch"].is<JsonArray>())
      for (JsonVariant c : doc["ch"].as<JsonArray>()) {
        if (st.nch >= N) break;
        st.ch[st.nch][0] = c[0] | 0;
        st.ch[st.nch][1] = c[1] | -90;
        st.nch++;
      }
    st.tally = str(doc["ts"], "off");
    st.tn = doc["tn"] | 0;
  }
}

// ---------------- หาเครื่อง WebMix ในวง LAN ----------------
bool discover() {
  if (hostOverride.length()) {
    int c = hostOverride.indexOf(':');
    IPAddress ip;
    if (!ip.fromString(c > 0 ? hostOverride.substring(0, c) : hostOverride)) return false;
    hostIp = ip;
    hostPort = c > 0 ? hostOverride.substring(c + 1).toInt() : DISCOVERY_PORT;
    return hostPort > 0;
  }
  udp.begin(0);
  for (IPAddress to : {WiFi.broadcastIP(), IPAddress(255, 255, 255, 255)}) {
    udp.beginPacket(to, DISCOVERY_PORT);
    udp.print("WEBMIX-HW?");
    udp.endPacket();
  }
  uint32_t t0 = millis();
  while (millis() - t0 < 1500) {
    int n = udp.parsePacket();
    if (n > 0) {
      char buf[48] = {0};
      udp.read(buf, sizeof buf - 1);
      if (!strncmp(buf, "WEBMIX-HW ", 10)) {
        hostIp = udp.remoteIP();
        hostPort = atoi(buf + 10);
        udp.stop();
        return hostPort > 0;
      }
    }
    delay(20);
  }
  udp.stop();
  return false;
}

void connectLoop() {
  if (cli.connected()) return;
  if (phase == P_RUN || phase == P_PAIR) {
    phase = P_SEARCH;
    led(false, false, false);
    screenMessage("Connection lost", "Looking for WebMix again...", "");
  }
  if (phase == P_DENIED && millis() - deniedAt < 30000) return;
  if (millis() - lastTry < 3000 && lastTry) return;
  lastTry = millis();
  if (WiFi.status() != WL_CONNECTED) {
    screenMessage("No Wi-Fi", "Reconnecting to " + WiFi.SSID() + "...", "Hold the screen at power-on to change Wi-Fi");
    return;
  }
  if (phase != P_DENIED) screenMessage("Looking for WebMix", "Open WebMix desktop app on the same Wi-Fi", "Settings > Control > Touchscreen devices");
  if (!discover()) return;
  if (!cli.connect(hostIp, hostPort, 3000)) return;
  cli.setNoDelay(true);
  rx = "";
  rx.reserve(4096);
  phase = P_SEARCH;
  sendHello();
  lastPing = millis();
}

// ---------------- จอสัมผัส ----------------
bool touching = false, longFired = false;
uint32_t touchAt = 0;
int tx0 = 0, ty0 = 0;
bool readTouch(int &x, int &y) {
  if (!ts.touched()) return false;
  TS_Point p = ts.getPoint();
  if (p.z < 200) return false;
  x = constrain(map(p.x, 200, 3700, 0, W), 0, W - 1);
  y = constrain(map(p.y, 240, 3800, 0, H), 0, H - 1);
  return true;
}
int gridIndex(int x, int y) {
  if (y < GY || y >= GY + 2 * (BH + 4)) return -1;
  int c = (x - GX) / (BW + GAP), r = (y - GY) / (BH + 4);
  return c >= 0 && c < 4 && r >= 0 && r < 2 ? r * 4 + c : -1;
}
void openSettings(bool on) {
  settingsOpen = on;
  forceRedraw();
  if (!on && phase == P_PAIR) screenPair();
  if (!on && phase != P_RUN && phase != P_PAIR) lastTry = 0;  // ขึ้นหน้าหาเครื่องอีกครั้ง
}

void onPress(int x, int y) {
  if (settingsOpen || phase != P_RUN) return;
  if (mode == "audio" && y >= 178) sendCmd("talk", -1, 1);
}
void onRelease(int x, int y, bool wasLong) {
  if (settingsOpen) {
    if (y < 76) return;
    int i = (y - 76) / 32;
    if (i == 0) {
      String m = MODES[(modeIndex() + 1) % 4];
      if (phase == P_RUN && cli.connected()) {
        JsonDocument d;
        d["t"] = "mode";
        d["m"] = m;
        send(d);
      }
      mode = m;
      tab = 0;
      prefs.putString("mode", mode);
    } else if (i == 1) {
      setBright(bright >= 100 ? 30 : bright + 35);
    } else if (i == 2) {
      devKey = "";
      prefs.remove("key");
      cli.stop();
      settingsOpen = false;
    } else if (i == 3) {
      screenMessage("Wi-Fi setup", "Restarting...", "Scan the QR code on the next screen");
      WiFiManager wm;
      wm.resetSettings();
      ESP.restart();
    } else if (i == 4) {
      openSettings(false);
      return;
    }
    sig[0] = 0;
    return;
  }
  if (phase != P_RUN) return;
  if (mode == "audio" && y >= 178) { sendCmd("talk", -1, 0); return; }
  if (wasLong) return;
  if (mode == "control" || mode == "audio") {
    if (y < 26) {
      if (x < 240) { tab = x / 80; sig[0] = 0; for (int i = 1; i < SLOTS; i++) sig[i] = 0; }
      return;
    }
    int k = gridIndex(x, y);
    if (mode == "control") {
      if (k >= 0) sendCmd(tab == 0 ? "pvw" : tab == 1 ? "ovl" : "macro", k);
      else if (y >= 178) {
        int b = x / 80;
        if (b == 0) sendCmd("cut");
        else if (b == 1) sendCmd("auto");
        else if (b == 2) sendCmd("ftb");
        // REC ต้องกดค้าง (กันกดพลาด) — ดู onLong
      }
    } else if (k >= 0) {
      sendCmd(tab == 0 ? "mute" : tab == 1 ? "mg" : "pad", k);
    }
  }
}
void onLong(int x, int y, uint32_t held) {
  if (settingsOpen || phase == P_SEARCH) {
    if (!settingsOpen && held > 3000) openSettings(true);
    return;
  }
  if (mode == "control" && phase == P_RUN) {
    int k = gridIndex(x, y);
    // กดค้างที่กล้องในแท็บ CAM = ตัดเข้า Program ทันที
    if (tab == 0 && k >= 0 && held > 600) { sendCmd("take", k); longFired = true; return; }
    if (y >= 178 && x >= 240 && held > 1000) { sendCmd("rec"); longFired = true; return; }
  }
  // แตะค้าง 3 วินาทีที่แถบบน (หรือที่ไหนก็ได้ในโหมด Tally / จอสถานะ) = ตั้งค่าบอร์ด
  bool area = mode == "tally" || mode == "status" || phase != P_RUN || (y < 26 && x >= 240);
  if (area && held > 3000) { longFired = true; openSettings(true); }
}

void touchLoop() {
  int x, y;
  bool now = readTouch(x, y);
  if (now && !touching) {
    touching = true;
    longFired = false;
    touchAt = millis();
    tx0 = x;
    ty0 = y;
    onPress(x, y);
  } else if (now && touching && !longFired) {
    onLong(tx0, ty0, millis() - touchAt);
  } else if (!now && touching) {
    touching = false;
    onRelease(tx0, ty0, longFired);
  }
}

// ---------------- เริ่มเครื่อง ----------------
WiFiManagerParameter *hostParam;
void setupWifi(bool forcePortal) {
  WiFiManager wm;
  wm.setTitle("WebMix CYD");
  wm.setConnectTimeout(20);
  hostParam = new WiFiManagerParameter("host", "WebMix computer address (optional, e.g. 192.168.1.20:8110)", hostOverride.c_str(), 40);
  wm.addParameter(hostParam);
  wm.setSaveParamsCallback([]() {
    hostOverride = String(hostParam->getValue());
    hostOverride.trim();
    prefs.putString("host", hostOverride);
  });
  wm.setAPCallback([](WiFiManager *) {
    screenWifiSetup();
    led(false, false, true);
  });
  bool ok = forcePortal ? wm.startConfigPortal(apSsid.c_str(), apPass.c_str()) : wm.autoConnect(apSsid.c_str(), apPass.c_str());
  if (!ok) ESP.restart();
  // หน้าตั้งค่าเก็บที่อยู่เครื่องไว้แล้ว (save params callback)
  led(false, false, false);
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_LED_R, OUTPUT);
  pinMode(PIN_LED_G, OUTPUT);
  pinMode(PIN_LED_B, OUTPUT);
  led(false, false, false);

  tft.init();
  tft.setRotation(1);
  ledcSetup(0, 5000, 8);
  ledcAttachPin(PIN_BL, 0);

  touchSpi.begin(PIN_T_CLK, PIN_T_MISO, PIN_T_MOSI, PIN_T_CS);
  ts.begin(touchSpi);
  ts.setRotation(1);

  prefs.begin("webmix", false);
  uint8_t mac[6];
  WiFi.macAddress(mac);
  char id[16];
  snprintf(id, sizeof id, "cyd-%02x%02x%02x", mac[3], mac[4], mac[5]);
  devId = id;
  devName = prefs.getString("name", String("CYD ") + String(id + 4));
  devKey = prefs.getString("key", "");
  mode = prefs.getString("mode", "tally");
  hostOverride = prefs.getString("host", "");
  // Wi-Fi ตั้งค่าของบอร์ด: ชื่อไม่ซ้ำกับบอร์ดอื่น · รหัสผ่านสุ่มครั้งแรกแล้วจำไว้ (ตัวอักษรที่อ่านไม่สับสน)
  apSsid = String("WebMix-CYD-") + String(id + 6);
  apPass = prefs.getString("appass", "");
  if (apPass.length() < 8) {
    const char *abc = "abcdefghjkmnpqrstuvwxyz23456789";
    apPass = "";
    for (int i = 0; i < 10; i++) apPass += abc[esp_random() % 31];
    prefs.putString("appass", apPass);
  }
  savedBright = prefs.getInt("bright", 80);
  setBright(savedBright);

  screenMessage("Starting", "Touch and hold the screen now", "to set up Wi-Fi");
  // แตะจอค้างตอนเปิดเครื่อง = เปิดหน้าตั้งค่า Wi-Fi
  bool portal = false;
  for (int i = 0; i < 15 && !portal; i++) {
    int x, y;
    if (readTouch(x, y)) portal = true;
    delay(100);
  }
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);  // ตอบเร็ว ไม่หน่วงตอนกดปุ่ม
  setupWifi(portal);
  screenMessage("Wi-Fi connected", WiFi.SSID() + "  " + WiFi.localIP().toString(), "");
}

void loop() {
  connectLoop();
  // อ่านทีละก้อน · บรรทัดยาวเกิน (ผิดรูปแบบ) ทิ้งทั้งบรรทัด
  static bool overflow = false;
  uint8_t buf[512];
  while (cli.connected() && cli.available()) {
    int n = cli.read(buf, sizeof buf);
    if (n <= 0) break;
    for (int i = 0; i < n; i++) {
      char c = (char)buf[i];
      if (c == '\n') {
        if (!overflow) handle(rx);
        rx = "";
        overflow = false;
      } else if (rx.length() < 16384) {
        rx += c;
      } else {
        overflow = true;
      }
    }
  }
  if (cli.connected() && millis() - lastPing > 5000) {
    lastPing = millis();
    cli.print("{\"t\":\"ping\"}\n");
  }
  touchLoop();
  static uint32_t lastDraw = 0;
  if (millis() - lastDraw > 60) {
    lastDraw = millis();
    draw();
  }
  if (bright != savedBright) { savedBright = bright; prefs.putInt("bright", bright); }
  delay(2);
}
