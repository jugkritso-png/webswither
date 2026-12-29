// WebMix CYD — บอร์ด ESP32-2432S028 เป็นอุปกรณ์ของ WebMix Pro ผ่าน Wi-Fi
//   ไฟ Tally · แผงปุ่มสลับภาพ · จอสถานะ · รีโมตเสียง · ภาพ Return · นาฬิกาพิธีกร · ภาพรวมกล้อง
//   (เลือกโหมดจากแอป หรือที่บอร์ด) · อัปเดตเฟิร์มแวร์ผ่าน Wi-Fi จากแอปที่จับคู่ไว้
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
#include <JPEGDEC.h>
#include <Update.h>
#include <WiFi.h>
#include <WiFiManager.h>
#include "portal.h"
#include <WiFiUdp.h>
#include <XPT2046_Touchscreen.h>
#include <esp_random.h>
#include <esp_wifi.h>
#include <esp_system.h>
#include <mbedtls/base64.h>

#include "qrcodegen.h"

#include <map>
#include <vector>

#ifndef FW_VERSION
#define FW_VERSION "1.0.0"
#endif
#ifndef FW_VARIANT
#define FW_VARIANT "cyd"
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
  bool ckOn = false, ckRun = false;  // นาฬิกาพิธีกร: มีการตั้งเวลา · กำลังเดิน
  long ck = 0, cd = 0;               // วินาทีที่เหลือ (ติดลบ = เกินเวลา) · ความยาวช่วง
} st;
uint32_t callSentAt = 0;  // โหมด Tally: แตะ = เรียกผู้กำกับ (ขึ้น "CALL SENT" ชั่วครู่)
bool retPvw = false;  // โหมด Return: ภาพใหญ่เป็น Preview แทน Program
uint32_t retFrames = 0, retFpsAt = 0;
int retFps = 0;
int retRssi = 0;  // สัญญาณ Wi-Fi ล่าสุด แสดงในโหมด Return
// อัปเดตเฟิร์มแวร์ผ่าน Wi-Fi
bool otaOn = false;
size_t otaSize = 0, otaGot = 0;

void send(JsonDocument &doc);  // ใช้ก่อนนิยาม (ตอบผลอัปเดตเฟิร์มแวร์)

// ---------------- ตัววาดแบบวาดเฉพาะส่วนที่เปลี่ยน ----------------
static const int SLOTS = 24;
uint32_t sig[SLOTS];
bool needFull = true;
int tab = 0;
bool settingsOpen = false;
bool modeMenu = false;  // หน้าเลือกโหมดแบบไอคอนเต็มจอ (เปิดจากแถว MODE)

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
  bool calling = callSentAt && millis() - callSentAt < 2500;
  if (changed(2, mix(mix(mix(st.ms, bmVer("msg")), hasMsg), calling))) {
    tft.fillRect(0, 190, W, 50, calling ? C_BLUE : hasMsg ? C_YELLOW : bg);
    if (calling) center("CALL SENT", 205, 4, C_TEXT, C_BLUE);
    else if (hasMsg) drawBm("msg", 10, 191, 300, 48, C_BG);
  }
  if (!calling) callSentAt = 0;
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

// ---------------- โหมดภาพ Return (ภาพ JPEG เล็กจากแอป ~4 ภาพ/วินาที) ----------------
// บรรทัดยาวสุด (ภาพ Return ~15-30 KB หลัง base64) · บัฟเฟอร์ถอดรหัสภาพจองครั้งเดียว ไม่จอง/คืนทุกภาพ
#define RX_MAX 40960
#define JPG_MAX 30720
const char *retErr = "";  // เหตุที่ภาพล่าสุดขึ้นไม่ได้ (แสดงใต้ fps ช่วยหาสาเหตุ)
uint32_t retErrAt = 0;
void retFail(const char *why) { retErr = why; retErrAt = millis(); }
// วาดภาพแบบ DMA สลับบัฟเฟอร์ 2 ชุด: ถอดรหัสบล็อกถัดไประหว่างที่บล็อกก่อนหน้ากำลังส่งไปจอ
bool useDma = false;
// บล็อกจากตัวถอดรหัสสูงสุด 2048 จุด · โหมดลื่นพิเศษขยาย 2 เท่า (1024 จุด → 4096)
#define DMA_PX 4096
static uint16_t dmaBuf[2][DMA_PX];
static uint8_t dmaSel = 0;
// กรอบสี Tally และป้ายบนภาพใหญ่ "อบ" ลงในทุกบล็อกของภาพก่อนส่งไปจอ
// (เดิมวาดภาพทับกรอบก่อนแล้วค่อยวาดกรอบใหม่ = กรอบกะพริบทุกภาพ)
static bool ovOn = false;        // กำลังวาดภาพใหญ่
static uint16_t ovBorder = 0;    // สีกรอบ (สลับไบต์แล้ว) · 0 = ไม่มีกรอบ
struct OvLabel { int16_t x, y, w, h; std::vector<uint16_t> px; };  // ป้ายที่วาดไว้แล้ว (สลับไบต์แล้ว)
static OvLabel ovTag, ovAir;
static void ovPaint(OvLabel &l, int16_t x, int16_t y, uint16_t w, uint16_t h, uint16_t *bmp) {
  if (l.px.empty() || x >= l.x + l.w || x + w <= l.x || y >= l.y + l.h || y + h <= l.y) return;
  for (int j = max<int>(y, l.y); j < min<int>(y + h, l.y + l.h); j++)
    for (int i = max<int>(x, l.x); i < min<int>(x + w, l.x + l.w); i++) bmp[(j - y) * w + (i - x)] = l.px[(j - l.y) * l.w + (i - l.x)];
}
static void ovComposite(int16_t x, int16_t y, uint16_t w, uint16_t h, uint16_t *bmp) {
  if (ovBorder && (x < 3 || y < 3 || x + w > W - 3 || y + h > 180 - 3))
    for (int j = 0; j < h; j++)
      for (int i = 0; i < w; i++) {
        int px = x + i, py = y + j;
        if (px < 3 || py < 3 || px >= W - 3 || (py >= 177 && py < 180)) bmp[j * w + i] = ovBorder;
      }
  ovPaint(ovTag, x, y, w, h, bmp);
  ovPaint(ovAir, x, y, w, h, bmp);
}
// ตัวถอดรหัส JPEGDEC (เร็วกว่า TJpgDec ราว 1.5–2 เท่า) · ส่งทีละบล็อกเข้าจอแบบ DMA สลับบัฟเฟอร์ 2 ชุด
static JPEGDEC jdec;
static int jdX = 0, jdY = 0, jdW = 0, jdH = 0;
static bool jdDbl = false;  // ภาพ 160×90 → ขยาย 2 เท่าเต็มพื้นที่ 320×180 (โหมดลื่นพิเศษ)
int jdOut(JPEGDRAW *p) {
  int sw = p->iWidthUsed > 0 ? p->iWidthUsed : p->iWidth, sh = p->iHeight;
  if (p->x + sw > jdW) sw = jdW - p->x;
  if (p->y + sh > jdH) sh = jdH - p->y;  // ขอบล่างของ MCU เกินภาพ — ไม่ทับแถบข้อความใต้ภาพ
  if (sw <= 0 || sh <= 0) return 1;
  const int k = jdDbl ? 2 : 1, w = sw * k, h = sh * k;
  if (w * h > DMA_PX) return 1;
  // บัฟเฟอร์นี้ว่างแน่นอน: pushImageDMA รอ DMA ก่อนหน้าเสร็จก่อนเริ่มอันใหม่เสมอ
  uint16_t *dst = dmaBuf[dmaSel];
  for (int j = 0; j < sh; j++) {
    const uint16_t *src = p->pPixels + j * p->iWidth;
    if (k == 1) memcpy(dst + j * w, src, sw * 2);
    else {
      uint16_t *r0 = dst + (2 * j) * w;
      for (int i = 0; i < sw; i++) r0[2 * i] = r0[2 * i + 1] = src[i];
      memcpy(r0 + w, r0, w * 2);
    }
  }
  const int X = jdX + p->x * k, Y = jdY + p->y * k;
  if (Y >= H) return 0;
  if (ovOn) ovComposite(X, Y, w, h, dst);
  if (useDma) {
    tft.pushImageDMA(X, Y, w, h, dst);
    dmaSel ^= 1;
  } else {
    tft.pushImage(X, Y, w, h, dst);
  }
  return 1;
}
// เวลาถอดรหัส+วาดภาพใหญ่ (ms เฉลี่ย) — ส่งกลับไปกับ ack ให้แอปตั้งเฟรมเรตที่บอร์ดวาดทัน
static volatile uint16_t retDms = 0;
uint16_t tallyColor() { return st.tally == "pgm" ? C_RED : st.tally == "pvw" ? C_GREEN : 0; }
// ทับบนภาพใหญ่ทุกครั้งที่ได้ภาพใหม่: กรอบสีเมื่อกล้องของบอร์ดนี้ขึ้นจอ · ป้าย PGM/PVW · เวลาออกอากาศ
// วาดป้ายลงหน่วยความจำ (ไม่ใช่จอ) ไว้ "อบ" ลงภาพ · ทำใหม่เฉพาะเมื่อข้อความเปลี่ยน
static TFT_eSprite ovSpr = TFT_eSprite(&tft);
static void ovMake(OvLabel &l, const String &text, int16_t x, int16_t y, uint16_t bg, bool right) {
  int w = tft.textWidth(text, 1) + 8, h = 12;
  l.x = right ? x - w : x;
  l.y = y;
  l.w = w;
  l.h = h;
  l.px.assign(w * h, 0);
  ovSpr.setColorDepth(16);
  if (!ovSpr.createSprite(w, h)) { l.px.clear(); return; }
  ovSpr.fillSprite(bg);
  ovSpr.setTextColor(C_TEXT, bg);
  ovSpr.setTextDatum(ML_DATUM);
  ovSpr.drawString(text, 4, 6, 1);
  for (int j = 0; j < h; j++)
    for (int i = 0; i < w; i++) l.px[j * w + i] = __builtin_bswap16(ovSpr.readPixel(i, j));
  ovSpr.deleteSprite();
}
void ovPrepare() {
  uint16_t tc = tallyColor();
  ovBorder = tc ? __builtin_bswap16(tc) : 0;
  static uint32_t tagSig = 0, airSig = 0;
  uint32_t ts = retPvw ? 2 : 1;
  if (ts != tagSig) { tagSig = ts; ovMake(ovTag, retPvw ? "PVW" : "PGM RETURN", 5, 5, retPvw ? C_GREEN_D : 0xC000, false); }
  String air = st.air ? "ON AIR " + hms(st.ot) : "";
  uint32_t as = air.length() ? mixs(7, air) : 0;
  if (as != airSig) { airSig = as; if (air.length()) ovMake(ovAir, air, W - 5, 5, C_BG, true); else ovAir.px.clear(); }
}
void retOverlay() {
  uint16_t tc = tallyColor();
  if (tc)
    for (int i = 0; i < 3; i++) tft.drawRect(i, i, W - 2 * i, 180 - 2 * i, tc);
  const char *tag = retPvw ? "PVW" : "PGM RETURN";
  int tw = tft.textWidth(tag, 1) + 8;
  tft.fillRect(5, 5, tw, 12, retPvw ? C_GREEN_D : 0xC000);
  tft.setTextDatum(ML_DATUM);
  tft.setTextColor(C_TEXT);
  tft.drawString(tag, 9, 11, 1);
  if (st.air) {
    String t = "ON AIR " + hms(st.ot);
    int w = tft.textWidth(t, 1) + 8;
    tft.fillRect(W - 5 - w, 5, w, 12, C_BG);
    tft.setTextDatum(MR_DATUM);
    tft.drawString(t, W - 9, 11, 1);
  }
}
void drawReturn() {
  if (changed(0, 77)) {  // ยังไม่มีภาพ
    tft.fillRect(0, 0, W, 180, 0x1082);
    center("Waiting for picture...", 82, 2, C_MUTED, 0x1082);
    tft.drawRect(6, 187, 80, 45, C_GREEN_D);
  }
  if (changed(1, mix(mix(bmVer("rn"), bmVer("rx")), retPvw))) {
    tft.fillRect(92, 182, 180, 58, C_BG);
    drawBm("rn", 92, 184, 180, 26, C_TEXT);
    drawBm("rx", 92, 212, 180, 22, C_MUTED);
  }
  bool err = retErrAt && millis() - retErrAt < 3000;
  // มุมขวาล่าง: fps · บัส · สัญญาณ Wi-Fi (อ่อนกว่า −70 dBm = สีเหลือง ภาพจะกระตุก) · เหตุที่ภาพขึ้นไม่ได้
  // วาดใหม่เฉพาะตอนค่าเปลี่ยน (ค่า RSSI อัปเดตทุก 2 วินาทีพร้อม fps)
  if (changed(2, mix(mix(mix(retFps, retPvw), (uint32_t)(retRssi + 200)), err ? (uint32_t)(uintptr_t)retErr : 0))) {
    tft.fillRect(274, 186, 46, 54, C_BG);
    tft.setTextDatum(MR_DATUM);
    tft.setTextColor(C_MUTED, C_BG);
    tft.drawString(String(retFps) + " fps", W - 4, 194, 1);
    tft.drawString(retPvw ? "PVW" : "PGM", W - 4, 206, 1);
    if (retRssi) {
      tft.setTextColor(retRssi <= -70 ? C_AMBER : C_MUTED, C_BG);
      tft.drawString(String(retRssi) + "dBm", W - 4, 218, 1);
    }
    if (err) { tft.setTextColor(C_AMBER, C_BG); tft.drawString(retErr, W - 4, 230, 1); }
  }
  if (retErrAt && millis() - retErrAt >= 3000) retErrAt = 0;
  if (millis() - retFpsAt >= 2000) {
    retRssi = WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : 0;
    retFps = (retFrames * 1000 + 500) / max<uint32_t>(1, millis() - retFpsAt);
    retFrames = 0;
    retFpsAt = millis();
  }
  if (st.tally == "pgm") led(true, false, false);
  else if (st.tally == "pvw") led(false, true, false);
  else led(false, false, false);
}

// ---------------- โหมดนาฬิกาพิธีกร ----------------
String mmss(long s) {
  bool neg = s < 0;
  s = labs(s);
  char b[16];
  snprintf(b, sizeof b, "%s%02ld:%02ld", neg ? "-" : "", s / 60, s % 60);
  return b;
}
void drawClock() {
  if (changed(0, mix(mix(bmVer("cs"), st.air), st.air ? 1 : 0))) {
    tft.fillRect(0, 0, W, 28, C_BG);
    drawBm("cs", 4, 2, 230, 24, C_TEXT);
    uint16_t c = st.air ? 0xC000 : C_PANEL;
    tft.fillRoundRect(W - 70, 5, 64, 18, 3, c);
    tft.setTextDatum(MC_DATUM);
    tft.setTextColor(C_TEXT, c);
    tft.drawString(st.air ? "ON AIR" : "OFF AIR", W - 38, 14, 2);
  }
  bool warn = st.ckOn && st.ck <= 60, over = st.ckOn && st.ck < 0;
  bool flash = over && (millis() / 500) % 2;
  if (changed(1, mix(mix(mix(st.ck, st.ckOn), flash), st.ckRun))) {
    tft.fillRect(0, 34, W, 110, C_BG);
    uint16_t c = !st.ckOn ? C_LINE : over ? (flash ? C_BG : C_RED) : warn ? C_AMBER : C_TEXT;
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(c, C_BG);
    tft.setTextSize(2);
    tft.drawString(st.ckOn ? mmss(st.ck) : "--:--", W / 2, 40, 7);
    tft.setTextSize(1);
    tft.setTextColor(C_MUTED, C_BG);
    String sub = !st.ckOn ? "No timer" : over ? "Over time" : st.ckRun ? "of " + mmss(st.cd) : "Paused  of " + mmss(st.cd);
    tft.drawString(sub, W / 2, 142, 2);
    int w = st.ckOn && st.cd > 0 ? map(constrain(st.cd - st.ck, 0, st.cd), 0, st.cd, 0, W - 20) : 0;
    tft.fillRect(10, 162, W - 20, 8, C_PANEL);
    tft.fillRect(10, 162, w, 8, over ? C_RED : warn ? C_AMBER : C_BLUE);
  }
  bool hasMsg = st.ms > 0 && bmVer("msg");
  if (changed(2, mix(mix(mix(st.ms, bmVer("msg")), hasMsg), bmVer("cx")))) {
    tft.fillRect(0, 178, W, 62, hasMsg ? C_YELLOW : C_BG);
    if (hasMsg) drawBm("msg", 10, 185, 300, 48, C_BG);
    else {
      tft.drawFastHLine(10, 180, W - 20, C_LINE);
      drawBm("cx", 10, 186, 300, 48, C_TEXT);
    }
  }
  if (over) led(flash, false, false);
  else if (warn) led(true, true, false);
  else led(false, false, false);
}

// ---------------- โหมดภาพรวมกล้อง ----------------
void drawMulti() {
  if (changed(0, mix(mix(st.air, st.air ? st.ot : 0), st.rec))) {
    tft.fillRect(0, 0, W, 24, C_BG);
    tft.setTextDatum(ML_DATUM);
    tft.setTextColor(C_MUTED, C_BG);
    tft.drawString("CAMERAS", 6, 12, 2);
    tft.setTextDatum(MR_DATUM);
    tft.setTextColor(st.air ? C_RED : C_MUTED, C_BG);
    tft.drawString(st.air ? "ON AIR " + hms(st.ot) : st.rec ? "REC" : "OFF AIR", W - 6, 12, 2);
  }
  const int tw = 78, th = 104;
  for (int k = 0; k < N; k++) {
    int s = st.in[k];
    uint16_t bg = s == 3 ? 0xC000 : s == 2 ? C_GREEN_D : s == 1 ? C_PANEL : C_BG;
    if (!changed(1 + k, mix(mix(s, bmVer("in" + String(k))), 900))) continue;
    int x = 1 + (k % 4) * (tw + 2), y = 27 + (k / 4) * (th + 4);
    tft.fillRoundRect(x, y, tw, th, 6, bg);
    if (!s) { tft.drawRoundRect(x, y, tw, th, 6, C_PANEL); continue; }
    tft.setTextDatum(TC_DATUM);
    tft.setTextColor(C_TEXT, bg);
    tft.drawString(String(k + 1), x + tw / 2, y + 6, 4);
    drawBm("in" + String(k), x + 1, y + 36, tw - 2, 36, C_TEXT);
    if (s >= 2) tft.drawString(s == 3 ? "PROGRAM" : "PREVIEW", x + tw / 2, y + th - 14, 1);
  }
  led(st.air, false, false);
}

// ---------------- อัปเดตเฟิร์มแวร์ ----------------
void otaScreen(const String &l1, int pct) {
  static int lastPct = -2;
  if (pct == lastPct && pct >= 0) return;
  if (pct < 0 || lastPct < 0) {
    tft.fillScreen(C_BG);
    tft.fillRect(0, 0, W, 34, C_AMBER);
    center("Updating firmware", 8, 4, C_BG, C_AMBER);
    center("Do not unplug the board", 200, 2, C_MUTED, C_BG);
  }
  lastPct = pct;
  tft.fillRect(0, 70, W, 40, C_BG);
  center(l1, 76, 4, C_TEXT, C_BG);
  tft.fillRect(20, 130, W - 40, 14, C_PANEL);
  if (pct > 0) tft.fillRect(20, 130, (W - 40) * pct / 100, 14, C_AMBER);
}
void otaReply(bool ok, const String &e) {
  JsonDocument d;
  d["t"] = "ota";
  d["ok"] = ok;
  if (e.length()) d["e"] = e;
  send(d);
}

// ---------------- แบตเตอรี่ (ตัวเลือก) ----------------
// ต่อวงจรแบ่งแรงดัน 100k/100k จากขั้วบวกแบต → IO35 (ช่อง P3) แล้วเปิด BATTERY ในหน้าตั้งค่า
// IO35 เป็นขา ADC1 อ่านได้แม้เปิด Wi-Fi · ไม่ได้ต่อสายไว้ = ปิดตัวเลือกนี้ (ขาลอยอ่านค่ามั่ว)
#define BAT_PIN 35
#define BAT_DIV 2.0f
bool batOn = false;
float batMv = 0;      // แรงดันแบตแบบกรองแล้ว (mV)
int batPct = -1;      // -1 = ไม่มีข้อมูล
uint32_t batAt = 0, batDrawAt = 0;
int batPercent(float mv) {
  // กราฟแรงดัน LiPo 1 เซลล์ขณะจ่ายไฟเบา ๆ (ประมาณ)
  static const int V[] = {3300, 3450, 3550, 3650, 3720, 3780, 3850, 3930, 4020, 4110, 4180};
  if (mv <= V[0]) return 0;
  for (int i = 1; i < 11; i++)
    if (mv < V[i]) return (i - 1) * 10 + (int)(10 * (mv - V[i - 1]) / (V[i] - V[i - 1]));
  return 100;
}
void batLoop() {
  if (!batOn) { batPct = -1; return; }
  if (millis() - batAt < 1000) return;
  batAt = millis();
  uint32_t sum = 0;
  for (int i = 0; i < 16; i++) sum += analogReadMilliVolts(BAT_PIN);
  float mv = sum / 16.0f * BAT_DIV;
  if (mv < 2500 || mv > 4500) { batPct = -1; batMv = 0; return; }  // ไม่ได้ต่อ / ค่าผิดปกติ
  batMv = batMv > 0 ? batMv * 0.85f + mv * 0.15f : mv;
  int p = batPercent(batMv);
  // กันตัวเลขกระโดดไปมา: เปลี่ยนเมื่อต่างเกิน 1%
  if (batPct < 0 || abs(p - batPct) > 1) batPct = p;
}
// ไอคอนแบตมุมขวาบน วาดซ้ำทุกครึ่งวินาที (จอหลายโหมดวาดทับบริเวณนี้ได้)
void drawBattery() {
  if (batPct < 0 || millis() - batDrawAt < 500) return;
  batDrawAt = millis();
  const int x = W - 52, y = 2, w = 50, h = 14;
  uint16_t col = batPct <= 15 ? C_RED : batPct <= 30 ? C_AMBER : C_GREEN;
  tft.fillRect(x, y, w, h, C_BG);
  tft.drawRect(x + 1, y + 2, 20, 10, C_TEXT);
  tft.fillRect(x + 21, y + 5, 2, 4, C_TEXT);
  int fw = constrain(batPct * 18 / 100, 1, 18);
  if (batPct > 15 || (millis() / 500) % 2) tft.fillRect(x + 2, y + 3, fw, 8, col);
  tft.setTextDatum(ML_DATUM);
  tft.setTextColor(batPct <= 15 ? C_RED : C_TEXT, C_BG);
  tft.drawString(String(batPct) + "%", x + 25, y + 7, 1);
}

// ---------------- หน้าตั้งค่าบนบอร์ด (แตะค้าง 3 วินาที) ----------------
static const int NMODES = 7;
static const char *const MODES[] = {"tally", "control", "status", "audio", "return", "clock", "multi"};
static const char *const MODE_NAMES[] = {"Tally light", "Switcher panel", "Status screen", "Audio remote", "Program return", "Presenter clock", "Camera overview"};
int modeIndex() {
  for (int i = 0; i < NMODES; i++)
    if (mode == MODES[i]) return i;
  return 0;
}
// ---------------- เมนูเลือกโหมดแบบไอคอน (Tile) ----------------
// 4×2 ช่อง: 7 โหมด + ปุ่มกลับ · ช่องของโหมดปัจจุบันขอบส้ม
static const char *const MODE_SHORT[] = {"Tally", "Switcher", "Status", "Audio", "Return", "Clock", "Cameras"};
static const int TILE_W = 76, TILE_H = 100, TILE_Y = 32, TILE_GAP = 4;
int tileAt(int x, int y) {
  if (y < TILE_Y) return -1;
  int c = (x - 2) / (TILE_W + TILE_GAP), r = (y - TILE_Y) / (TILE_H + TILE_GAP);
  if (c < 0 || c > 3 || r < 0 || r > 1) return -1;
  return r * 4 + c;
}
void modeIcon(int i, int cx, int cy) {
  switch (i) {
    case 0:  // ไฟ Tally: วงกลมแดง
      tft.fillCircle(cx, cy, 18, C_RED);
      tft.drawCircle(cx, cy, 22, C_RED_D);
      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(C_TEXT, C_RED);
      tft.drawString("1", cx, cy + 1, 4);
      break;
    case 1:  // แผงปุ่ม: ปุ่ม 3×2 + แถบ CUT
      for (int k = 0; k < 6; k++) tft.fillRoundRect(cx - 24 + (k % 3) * 17, cy - 20 + (k / 3) * 15, 14, 12, 2, k == 1 ? C_RED : k == 4 ? C_GREEN : C_MUTED);
      tft.fillRoundRect(cx - 24, cy + 11, 48, 10, 2, C_AMBER);
      break;
    case 2:  // จอสถานะ: ป้าย ON AIR + มิเตอร์
      tft.fillRoundRect(cx - 26, cy - 20, 52, 16, 3, C_RED);
      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(C_TEXT, C_RED);
      tft.drawString("ON AIR", cx, cy - 12, 1);
      for (int k = 0; k < 5; k++) tft.fillRect(cx - 24 + k * 10, cy + 2 + (4 - k) * 3, 7, 18 - (4 - k) * 3, k < 3 ? C_GREEN : k == 3 ? C_AMBER : C_RED);
      break;
    case 3:  // รีโมตเสียง: เฟดเดอร์ 3 ตัว
      for (int k = 0; k < 3; k++) {
        int x = cx - 16 + k * 16, ky = cy - 12 + k * 9;
        tft.drawFastVLine(x, cy - 20, 40, C_MUTED);
        tft.fillRoundRect(x - 6, ky, 12, 8, 2, k == 1 ? C_AMBER : C_TEXT);
      }
      break;
    case 4:  // ดูภาพ Return: จอ + ปุ่มเล่น
      tft.drawRoundRect(cx - 26, cy - 18, 52, 32, 3, C_TEXT);
      tft.fillTriangle(cx - 6, cy - 10, cx - 6, cy + 6, cx + 8, cy - 2, C_RED);
      tft.fillRect(cx - 10, cy + 16, 20, 3, C_MUTED);
      break;
    case 5:  // นาฬิกาพิธีกร: หน้าปัด
      tft.drawCircle(cx, cy, 20, C_TEXT);
      tft.drawCircle(cx, cy, 19, C_TEXT);
      tft.drawLine(cx, cy, cx, cy - 14, C_TEXT);
      tft.drawLine(cx, cy, cx + 10, cy + 4, C_AMBER);
      tft.fillCircle(cx, cy, 2, C_AMBER);
      break;
    default:  // ภาพรวมกล้อง: ตาราง 4×2
      for (int k = 0; k < 8; k++) {
        uint16_t c = k == 1 ? C_RED : k == 2 ? C_GREEN : C_MUTED;
        tft.drawRect(cx - 26 + (k % 4) * 13, cy - 12 + (k / 4) * 13, 12, 12, c);
        if (k == 1 || k == 2) tft.fillRect(cx - 24 + (k % 4) * 13, cy - 10 + (k / 4) * 13, 8, 8, c);
      }
      break;
  }
}
void drawModeMenu() {
  tft.fillScreen(C_BG);
  tft.fillRect(0, 0, W, 28, C_PANEL);
  tft.setTextDatum(ML_DATUM);
  tft.setTextColor(C_TEXT, C_PANEL);
  tft.drawString("Choose mode", 10, 14, 2);
  tft.setTextDatum(MR_DATUM);
  tft.setTextColor(C_MUTED, C_PANEL);
  tft.drawString("tap to select", W - 10, 14, 1);
  int cur = modeIndex();
  for (int i = 0; i < 8; i++) {
    int x = 2 + (i % 4) * (TILE_W + TILE_GAP), y = TILE_Y + (i / 4) * (TILE_H + TILE_GAP);
    bool on = i == cur;
    uint16_t bg = i == 7 ? C_BG : C_PANEL;
    tft.fillRoundRect(x, y, TILE_W, TILE_H, 8, bg);
    if (on) { tft.drawRoundRect(x, y, TILE_W, TILE_H, 8, C_AMBER); tft.drawRoundRect(x + 1, y + 1, TILE_W - 2, TILE_H - 2, 7, C_AMBER); }
    else if (i == 7) tft.drawRoundRect(x, y, TILE_W, TILE_H, 8, C_MUTED);
    int cx = x + TILE_W / 2;
    if (i < 7) {
      modeIcon(i, cx, y + 40);
      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(on ? C_AMBER : C_TEXT, bg);
      tft.drawString(MODE_SHORT[i], cx, y + TILE_H - 16, 2);
    } else {
      tft.fillTriangle(cx - 12, y + 40, cx + 2, y + 30, cx + 2, y + 50, C_TEXT);
      tft.fillRect(cx + 2, y + 37, 12, 6, C_TEXT);
      tft.setTextDatum(MC_DATUM);
      tft.setTextColor(C_MUTED, bg);
      tft.drawString("Back", cx, y + TILE_H - 16, 2);
    }
  }
}
void setMode(const String &m) {
  if (phase == P_RUN && cli.connected()) {
    JsonDocument d;
    d["t"] = "mode";
    d["m"] = m;
    send(d);
  }
  mode = m;
  tab = 0;
  prefs.putString("mode", mode);
}

void drawSettings() {
  if (!changed(0, mix(mix(mix(mix(mixs(mixs(1234, mode), WiFi.localIP().toString()), bright), batOn), batPct), modeMenu))) return;
  if (modeMenu) { drawModeMenu(); return; }
  tft.fillScreen(C_BG);
  tft.fillRect(0, 0, W, 30, C_PANEL);
  tft.setTextDatum(ML_DATUM);
  tft.setTextColor(C_TEXT, C_PANEL);
  tft.drawString("Device settings", 10, 15, 2);
  tft.setTextColor(C_MUTED, C_BG);
  tft.drawString(devName + "  (" + devId + ")", 10, 42, 2);
  tft.drawString("IP " + WiFi.localIP().toString() + "  WebMix " + (hostPort ? hostIp.toString() + ":" + hostPort : String("-")) + "  v" FW_VERSION, 10, 60, 1);
  const char *labels[] = {"MODE", "BRIGHT", "BATTERY", "UNPAIR", "WI-FI", "BACK"};
  String bv = !batOn ? String("off (IO35)") : batPct < 0 ? String("on - no reading") : String(batPct) + "%  " + String(batMv / 1000.0f, 2) + " V";
  String vals[] = {MODE_NAMES[modeIndex()], String(bright) + "%", bv, devKey.length() ? "paired" : "-", WiFi.SSID(), ""};
  for (int i = 0; i < 6; i++) {
    int y = 72 + i * 28;
    tft.fillRoundRect(6, y, W - 12, 25, 5, i == 5 ? C_BLUE : C_PANEL);
    tft.setTextDatum(ML_DATUM);
    tft.setTextColor(C_TEXT, i == 5 ? C_BLUE : C_PANEL);
    tft.drawString(labels[i], 16, y + 13, 2);
    tft.setTextDatum(MR_DATUM);
    tft.drawString(vals[i], W - 16, y + 13, 2);
  }
}

void draw() {
  // ช่วงหาเครื่อง / จับคู่ ใช้หน้าจอเฉพาะ (screenMessage / screenPair) — ไม่ล้างจอทับ
  if (otaOn) return;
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
  else if (mode == "return") drawReturn();
  else if (mode == "clock") drawClock();
  else if (mode == "multi") drawMulti();
  else drawAudio();
  drawBattery();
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
  d["var"] = FW_VARIANT;
  d["board"] = "ESP32-2432S028";
  d["bin"] = 1;  // รับภาพ Return แบบไบนารีได้
  // รายละเอียดฮาร์ดแวร์ ให้แอปแสดงในหน้ารายละเอียดอุปกรณ์
  JsonObject h = d["hw"].to<JsonObject>();
  h["chip"] = ESP.getChipModel();
  h["rev"] = ESP.getChipRevision();
  h["cores"] = ESP.getChipCores();
  h["mhz"] = ESP.getCpuFreqMHz();
  h["flash"] = ESP.getFlashChipSize();
  h["app"] = ESP.getSketchSize();
  h["slot"] = ESP.getFreeSketchSpace();
  h["mac"] = WiFi.macAddress();
  h["sdk"] = ESP.getSdkVersion();
  h["built"] = __DATE__ " " __TIME__;
  h["reset"] = (int)esp_reset_reason();
  h["ssid"] = WiFi.SSID();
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

// ---------------- ภาพ Return แบบ 2 คอร์ ----------------
// คอร์ 1 (loop): รับข้อมูล Wi-Fi + ถอด base64 ลงบัฟเฟอร์ว่าง แล้วตอบ ack ทันที
// คอร์ 0 (retTask): ถอดรหัส JPEG + วาดลงจอ — ระหว่างวาด คอร์ 1 รับภาพถัดไปได้เลย
// บัฟเฟอร์ 2 ชุด: ภาพที่รอวาดถูกแทนด้วยภาพใหม่กว่าเสมอ (ไม่ค้างคิว ภาพไม่ล่าช้า)
// จอใช้ร่วมกัน 2 คอร์ → ทุกการวาดต้องถือ tftLock
SemaphoreHandle_t tftLock = nullptr;
struct TftGuard {
  TftGuard() { if (tftLock) xSemaphoreTake(tftLock, portMAX_DELAY); }
  ~TftGuard() { if (tftLock) xSemaphoreGive(tftLock); }
};
static uint8_t *retBuf[2] = {nullptr, nullptr};
static size_t retLen[2];
static bool retSmall[2];
static volatile int retPending = -1, retDrawing = -1;
static portMUX_TYPE retMux = portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t retTaskH = nullptr;

void drawJpgFrame(const uint8_t *jb, size_t olen, bool small) {
  if (!jdec.openRAM((uint8_t *)jb, (int)olen, jdOut)) return;
  jdec.setPixelType(RGB565_BIG_ENDIAN);
  const int jw = jdec.getWidth(), jh = jdec.getHeight();
  if (small && jw <= 80 && jh <= 45) {
    jdX = 6; jdY = 187; jdW = jw; jdH = jh; jdDbl = false;
    tft.startWrite();
    jdec.decode(0, 0, 0);
    if (useDma) tft.dmaWait();
    tft.endWrite();
    tft.drawRect(5, 186, 82, 47, retPvw ? 0xC000 : C_GREEN_D);
  } else if (!small && jw <= W && jh <= 180) {
    const uint32_t t0 = millis();
    sig[0] = 77;  // มีภาพแล้ว — ไม่ต้องขึ้น "Waiting"
    jdDbl = jw <= W / 2 && jh <= 90;
    jdX = 0; jdY = 0; jdW = jw; jdH = jh;
    if (jdDbl) jdec.setMaxOutputSize(4);  // บล็อกเล็กพอให้ขยาย 2 เท่าแล้วยังลงบัฟเฟอร์
    ovPrepare();
    ovOn = true;  // กรอบและป้ายอบลงภาพเลย ไม่วาดทับทีหลัง (ไม่กะพริบ)
    tft.startWrite();
    jdec.decode(0, 0, 0);
    if (useDma) tft.dmaWait();
    tft.endWrite();
    ovOn = false;
    const uint32_t dt = millis() - t0;
    retDms = retDms ? (retDms * 3 + dt) / 4 : dt;
    retFrames++;
  }
  jdec.close();
}

void retTask(void *) {
  for (;;) {
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    for (;;) {
      int idx;
      portENTER_CRITICAL(&retMux);
      idx = retPending;
      if (idx >= 0) { retDrawing = idx; retPending = -1; }
      portEXIT_CRITICAL(&retMux);
      if (idx < 0) break;
      {
        TftGuard g;
        if (mode == "return" && phase == P_RUN && !settingsOpen && !otaOn) drawJpgFrame(retBuf[idx], retLen[idx], retSmall[idx]);
      }
      portENTER_CRITICAL(&retMux);
      retDrawing = -1;
      portEXIT_CRITICAL(&retMux);
    }
  }
}

// เลือกบัฟเฟอร์ที่ไม่ได้กำลังวาด · ถ้ามันคือภาพที่รอวาด ยกเลิกภาพนั้น (ภาพใหม่กว่ามาแทน)
// ack + เวลาวาดภาพเฉลี่ย (d, ms)
void retAck() {
  char b[40];
  snprintf(b, sizeof b, "{\"t\":\"ack\",\"d\":%u}\n", (unsigned)retDms);
  cli.print(b);
}
int retPick() {
  int idx;
  portENTER_CRITICAL(&retMux);
  idx = retDrawing >= 0 ? 1 - retDrawing : (retPending >= 0 ? 1 - retPending : 0);
  if (retPending == idx) retPending = -1;
  portEXIT_CRITICAL(&retMux);
  return idx;
}
// ภาพพร้อมแล้ว → ปลุกคอร์ 0 ให้วาด
void retCommit(int idx, size_t len, bool small) {
  retLen[idx] = len;
  retSmall[idx] = small;
  portENTER_CRITICAL(&retMux);
  retPending = idx;
  portEXIT_CRITICAL(&retMux);
  if (retTaskH) xTaskNotifyGive(retTaskH);
}
bool retAccept() { return mode == "return" && phase == P_RUN && !settingsOpen; }

// ภาพ Return แบบไบนารี (แอป 1.1.66+): บรรทัดหัว {"t":"jpb","n":ความยาว,"s":0|1} ตามด้วยไบต์ JPEG ดิบ
// ไม่ต้องถอด base64 และข้อมูลเล็กลง ~25% · รับตรงลงบัฟเฟอร์ภาพเลย ไม่ผ่าน String
static size_t binLeft = 0, binGot = 0;
static int binIdx = -1;
static bool binSmall = false;
void jpbStart(const String &line) {
  int a = line.indexOf("\"n\":");
  long n = a >= 0 ? line.substring(a + 4).toInt() : 0;
  if (n <= 0 || n > 65536) { cli.print("{\"t\":\"ack\"}\n"); return; }
  binLeft = n;
  binGot = 0;
  binSmall = line.indexOf("\"s\":1") >= 0;
  binIdx = -1;  // -1 = อ่านทิ้ง
  if (!retAccept()) return;
  if (!retBuf[0] || !retBuf[1]) retFail("no memory");
  else if ((size_t)n > JPG_MAX) retFail("frame too big");
  else binIdx = retPick();
}
void jpbDone() {
  if (binIdx >= 0 && binGot > 4) retCommit(binIdx, binGot, binSmall);
  binIdx = -1;
  retAck();
}

// ภาพ Return: "big" 320×180 ที่มุมบน · "sm" 80×45 ภาพเล็กของอีกบัส (ไม่แตะจอ — แค่เตรียมข้อมูล)
void handleJpg(const String &line) {
  int a = line.indexOf("\"d\":\"");
  int b = a >= 0 ? line.indexOf('"', a + 5) : -1;
  bool small = line.indexOf("\"s\":\"sm\"") >= 0;
  size_t olen = 0;
  if (a >= 0 && b > a + 5 && retAccept()) {
    if (!retBuf[0] || !retBuf[1]) retFail("no memory");
    else if ((size_t)(b - a - 5) * 3 / 4 > JPG_MAX) retFail("frame too big");
    else {
      int idx = retPick();
      if (mbedtls_base64_decode(retBuf[idx], JPG_MAX, &olen, (const unsigned char *)line.c_str() + a + 5, b - a - 5) == 0 && olen > 4) {
        retCommit(idx, olen, small);
      } else if (!retErrAt) {
        retFail("bad data");
      }
    }
  }
  retAck();  // ตอบทันที: แอปส่งภาพถัดไประหว่างที่คอร์ 0 กำลังวาด
}

void handleMsg(const String &line);
void handle(const String &line) {
  // ภาพ Return: ทางลัด ไม่ผ่าน ArduinoJson (ไม่ต้องคัดลอกข้อความ ~30 KB ทุกภาพ) และไม่รอจอ
  if (line.length() > 2000 && line.indexOf("\"t\":\"jpg\"") >= 0) { handleJpg(line); return; }
  if (line.startsWith("{\"t\":\"jpb\"")) { jpbStart(line); return; }
  TftGuard g;
  handleMsg(line);
}
void handleMsg(const String &line) {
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
  } else if (t == "jpg") {
    handleJpg(line);
  } else if (t == "ota") {
    // เริ่มอัปเดต: รับเฉพาะจาก WebMix ที่จับคู่แล้ว
    if (phase != P_RUN) return;
    otaSize = doc["size"] | 0;
    otaGot = 0;
    if (otaSize < 100000 || !Update.begin(otaSize)) { otaReply(false, otaSize < 100000 ? "bad size" : Update.errorString()); return; }
    otaOn = true;
    settingsOpen = false;
    otaScreen("Receiving 0%", -1);
    led(false, false, true);
    JsonDocument r;
    r["t"] = "otn";
    r["o"] = 0;
    send(r);
  } else if (t == "otc") {
    if (!otaOn) return;
    size_t o = doc["o"] | 0, olen = 0;
    const char *d = doc["d"] | "";
    size_t n = strlen(d);
    std::vector<uint8_t> buf(n * 3 / 4 + 4);
    bool bad = o != otaGot || mbedtls_base64_decode(buf.data(), buf.size(), &olen, (const unsigned char *)d, n) != 0 || olen == 0 || otaGot + olen > otaSize;
    if (bad || Update.write(buf.data(), olen) != olen) {
      Update.abort();
      otaOn = false;
      otaReply(false, bad ? "bad chunk" : Update.errorString());
      forceRedraw();
      return;
    }
    otaGot += olen;
    otaScreen("Receiving " + String(otaGot * 100 / otaSize) + "%", otaGot * 100 / otaSize);
    if (otaGot < otaSize) {
      JsonDocument r;
      r["t"] = "otn";
      r["o"] = otaGot;
      send(r);
      return;
    }
    // ตรวจภาพเฟิร์มแวร์ (checksum / SHA-256 ในไฟล์) ก่อนสลับไปใช้
    if (!Update.end(true)) {
      otaOn = false;
      otaReply(false, Update.errorString());
      forceRedraw();
      return;
    }
    otaReply(true, "");
    otaScreen("Done - restarting", 100);
    cli.flush();
    delay(800);
    ESP.restart();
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
    st.ckOn = !doc["ck"].isNull();
    st.ck = doc["ck"] | 0;
    st.cd = doc["cd"] | 0;
    st.ckRun = doc["cr"] | false;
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
  esp_wifi_set_ps(WIFI_PS_NONE);  // ย้ำปิดโหมดประหยัดพลังงาน Wi-Fi ทุกครั้งที่ต่อใหม่ (ไม่หน่วงเป็นพักๆ)
  binLeft = 0;
  binIdx = -1;
  rx = "";
  rx.reserve(RX_MAX);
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
  modeMenu = false;
  forceRedraw();
  if (!on && phase == P_PAIR) screenPair();
  if (!on && phase != P_RUN && phase != P_PAIR) lastTry = 0;  // ขึ้นหน้าหาเครื่องอีกครั้ง
}

void onPress(int x, int y) {
  if (settingsOpen || phase != P_RUN) return;
  if (mode == "audio" && y >= 178) sendCmd("talk", -1, 1);
}
void onRelease(int x, int y, bool wasLong) {
  if (settingsOpen && modeMenu) {
    // แตะไอคอน = เปลี่ยนโหมดแล้วกลับหน้าใช้งานทันที · ช่องสุดท้าย = กลับหน้าตั้งค่า
    int t = tileAt(x, y);
    if (t < 0) return;
    modeMenu = false;
    if (t < NMODES) { setMode(MODES[t]); openSettings(false); return; }
    sig[0] = 0;
    return;
  }
  if (settingsOpen) {
    if (y < 72) return;
    int i = (y - 72) / 28;
    if (i == 0) {
      modeMenu = true;
    } else if (i == 1) {
      setBright(bright >= 100 ? 30 : bright + 35);
    } else if (i == 2) {
      batOn = !batOn;
      batMv = 0;
      batAt = 0;
      prefs.putBool("bat", batOn);
    } else if (i == 3) {
      devKey = "";
      prefs.remove("key");
      cli.stop();
      settingsOpen = false;
    } else if (i == 4) {
      screenMessage("Wi-Fi setup", "Restarting...", "Scan the QR code on the next screen");
      WiFiManager wm;
      wm.resetSettings();
      ESP.restart();
    } else if (i == 5) {
      openSettings(false);
      return;
    }
    sig[0] = 0;
    return;
  }
  if (phase != P_RUN) return;
  if (mode == "audio" && y >= 178) { sendCmd("talk", -1, 0); return; }
  if (wasLong) return;
  if (mode == "tally") {
    // แตะจอ = เรียกผู้กำกับ (กันแตะซ้ำรัว ๆ: เว้น 3 วินาที)
    static uint32_t lastCall = 0;
    if (millis() - lastCall > 3000) { lastCall = millis(); callSentAt = millis(); sendCmd("callme"); }
    return;
  }
  if (mode == "return") {
    // แตะ = สลับภาพใหญ่ Program ↔ Preview
    retPvw = !retPvw;
    JsonDocument d;
    d["t"] = "view";
    d["s"] = retPvw ? "pvw" : "pgm";
    send(d);
    sig[0] = 0;
    sig[1] = sig[2] = 0;
    return;
  }
  if (mode == "multi") {
    // แตะกล้อง = เรียกตากล้องคนนั้น (บอร์ด Tally ของกล้องนั้นกะพริบ)
    if (y >= 27) {
      int k = (y - 27) / 108 * 4 + constrain(x / 80, 0, 3);
      if (k >= 0 && k < N && st.in[k]) sendCmd("call", k);
    }
    return;
  }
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
  bool area = mode == "tally" || mode == "status" || mode == "return" || mode == "clock" || mode == "multi" || phase != P_RUN || (y < 26 && x >= 240);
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
WiFiManagerParameter *hostParam, *entSsidParam, *entUserParam, *entPassParam;
// Wi-Fi องค์กร (WPA2/WPA3-Enterprise · ใส่ชื่อผู้ใช้ + รหัสผ่านตอนต่อ): ผู้ใช้กรอกเองในหน้าตั้งค่าบนมือถือ
// เก็บในหน่วยความจำของบอร์ด · ลอง PEAP ก่อน (ใช้กันมากสุด) ไม่ได้ค่อยลอง TTLS
String entSsid, entUser, entPass;
bool connectEnterprise() {
  if (!entSsid.length() || !entUser.length()) return false;
  const wpa2_auth_method_t methods[] = {WPA2_AUTH_PEAP, WPA2_AUTH_TTLS};
  const char *names[] = {"PEAP", "TTLS"};
  for (int m = 0; m < 2; m++) {
    screenMessage("Connecting (" + String(names[m]) + ")", entSsid, "Enterprise Wi-Fi  -  user " + entUser);
    WiFi.disconnect(true);
    delay(200);
    WiFi.mode(WIFI_STA);
    WiFi.begin(entSsid.c_str(), methods[m], entUser.c_str(), entUser.c_str(), entPass.c_str());
    for (int i = 0; i < 100 && WiFi.status() != WL_CONNECTED; i++) delay(200);  // ~20 วินาที
    if (WiFi.status() == WL_CONNECTED) { WiFi.setSleep(false); esp_wifi_set_ps(WIFI_PS_NONE); return true; }
  }
  screenMessage("Enterprise Wi-Fi failed", entSsid, "Check user / password. Hold screen at power-on to fix.", C_RED);
  delay(3000);
  return false;
}
void setupWifi(bool forcePortal) {
  // เคยตั้ง Wi-Fi องค์กรไว้: ต่อเองเลย ไม่ต้องผ่านหน้าตั้งค่า
  if (!forcePortal && connectEnterprise()) return;
  WiFiManager wm;
  wm.setTitle("WebMix CYD");
  // หน้าตั้งค่าบนมือถือ: ธีม WebMix + ภาษาไทย · เมนูเหลือเท่าที่ใช้ (ไม่มีอัปเดต/ลบข้อมูลผ่านหน้านี้)
  wm.setCustomHeadElement(PORTAL_HEAD);
  std::vector<const char *> menu = {"wifi", "info", "restart"};
  wm.setMenu(menu);
  wm.setShowInfoUpdate(false);
  wm.setShowInfoErase(false);
  wm.setMinimumSignalQuality(8);
  wm.setRemoveDuplicateAPs(true);
  wm.setConnectTimeout(20);
  hostParam = new WiFiManagerParameter("host", "WebMix computer address (optional, e.g. 192.168.1.20:8110)", hostOverride.c_str(), 40);
  wm.addParameter(hostParam);
  // Wi-Fi องค์กร: กรอก 3 ช่องนี้ (ไม่ต้องใส่รหัสผ่านด้านบน) · ล้างชื่อเครือข่าย = เลิกใช้ · เว้นรหัสผ่าน = ใช้รหัสเดิม
  entSsidParam = new WiFiManagerParameter("ent_ssid", "Enterprise Wi-Fi name (only for Wi-Fi that asks for a username)", entSsid.c_str(), 32);
  entUserParam = new WiFiManagerParameter("ent_user", "Enterprise username", entUser.c_str(), 64, "autocomplete='username' autocapitalize='none'");
  entPassParam = new WiFiManagerParameter("ent_pass", entPass.length() ? "Enterprise password (leave empty to keep)" : "Enterprise password", "", 64, "type='password' autocomplete='current-password'");
  wm.addParameter(entSsidParam);
  wm.addParameter(entUserParam);
  wm.addParameter(entPassParam);
  wm.setSaveParamsCallback([]() {
    hostOverride = String(hostParam->getValue());
    hostOverride.trim();
    prefs.putString("host", hostOverride);
    entSsid = String(entSsidParam->getValue());
    entSsid.trim();
    entUser = String(entUserParam->getValue());
    entUser.trim();
    String pw = String(entPassParam->getValue());
    if (!entSsid.length()) { entUser = ""; entPass = ""; }
    else if (pw.length()) entPass = pw;
    prefs.putString("ent_ssid", entSsid);
    prefs.putString("ent_user", entUser);
    prefs.putString("ent_pass", entPass);
  });
  wm.setBreakAfterConfig(true);  // กดบันทึกแล้วออกจากหน้าตั้งค่าแม้ต่อแบบปกติไม่ได้ (Wi-Fi องค์กรต่อเองด้านล่าง)
  wm.setAPCallback([](WiFiManager *) {
    screenWifiSetup();
    led(false, false, true);
  });
  bool ok = forcePortal ? wm.startConfigPortal(apSsid.c_str(), apPass.c_str()) : wm.autoConnect(apSsid.c_str(), apPass.c_str());
  if (!ok && WiFi.status() != WL_CONNECTED) ok = connectEnterprise();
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
  useDma = tft.initDMA();
  // ภาพ Return: บัฟเฟอร์ 2 ชุด + งานวาดบนคอร์ 0 (loop อยู่คอร์ 1)
  tftLock = xSemaphoreCreateMutex();
  retBuf[0] = (uint8_t *)malloc(JPG_MAX);
  retBuf[1] = (uint8_t *)malloc(JPG_MAX);
  xTaskCreatePinnedToCore(retTask, "ret", 6144, nullptr, 1, &retTaskH, 0);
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
  entSsid = prefs.getString("ent_ssid", "");
  entUser = prefs.getString("ent_user", "");
  entPass = prefs.getString("ent_pass", "");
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
  batOn = prefs.getBool("bat", false);
  analogSetPinAttenuation(BAT_PIN, ADC_11db);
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
  esp_wifi_set_ps(WIFI_PS_NONE);
  setupWifi(portal);
  screenMessage("Wi-Fi connected", WiFi.SSID() + "  " + WiFi.localIP().toString(), "");
}

void loopBody();
void loop() {
  loopBody();
  delay(2);  // ปล่อยจอให้คอร์ 0 วาดภาพ Return
}
void loopBody() {
  { TftGuard g; connectLoop(); }
  // อ่านทีละก้อน · บรรทัดยาวเกิน (ผิดรูปแบบ) ทิ้งทั้งบรรทัด
  // ต่อทีละช่วงจนเจอขึ้นบรรทัด (เดิมต่อทีละตัวอักษร ช้าเมื่อบรรทัดภาพยาว ~30 KB)
  static bool overflow = false;
  static uint8_t buf[4096];  // อ่านทีละก้อนใหญ่ขึ้น: เรียก read น้อยครั้งลง
  while (cli.connected() && cli.available()) {
    int n = cli.read(buf, sizeof buf);
    if (n <= 0) break;
    int from = 0;
    while (from < n) {
      if (binLeft) {  // กำลังรับไบต์ภาพดิบ
        size_t take = min((size_t)(n - from), binLeft);
        if (binIdx >= 0) memcpy(retBuf[binIdx] + binGot, buf + from, take);
        binGot += take;
        binLeft -= take;
        from += take;
        if (!binLeft) jpbDone();
        continue;
      }
      const uint8_t *nl = (const uint8_t *)memchr(buf + from, '\n', n - from);
      int end = nl ? (int)(nl - buf) : n, len = end - from;
      if (len > 0 && !overflow) {
        if (rx.length() + len < RX_MAX) rx.concat((const char *)buf + from, len);
        else overflow = true;
      }
      if (nl) {
        if (!overflow) handle(rx);
        else { cli.print("{\"t\":\"ack\"}\n"); retFail("frame too big"); }  // บรรทัดยาวเกิน (ภาพใหญ่เกิน) — ตอบให้แอปส่งต่อ
        rx = "";  // เก็บพื้นที่ที่จองไว้ ไม่คืนหน่วยความจำ
        overflow = false;
      }
      from = end + 1;
    }
  }
  TftGuard g;  // ส่วนที่เหลือของรอบนี้ใช้จอ — กันไม่ให้วาดชนกับคอร์ 0
  if (cli.connected() && millis() - lastPing > 5000) {
    lastPing = millis();
    // ping + สถานะบอร์ดให้แอปแสดง: สัญญาณ Wi-Fi · IP · เวลาทำงาน · หน่วยความจำว่าง
    char b[192];
    snprintf(b, sizeof b, "{\"t\":\"info\",\"rssi\":%d,\"ip\":\"%s\",\"up\":%lu,\"heap\":%u,\"ch\":%d,\"bat\":%d,\"bv\":%d}\n", WiFi.RSSI(),
             WiFi.localIP().toString().c_str(), (unsigned long)(millis() / 1000), (unsigned)ESP.getFreeHeap(), WiFi.channel(), batPct, (int)batMv);
    cli.print(b);
  }
  if (otaOn && !cli.connected()) { Update.abort(); otaOn = false; forceRedraw(); }
  // โหมด Return: อ่านทัชไม่เกิน ~30 ครั้ง/วินาที เหลือเวลาให้รับภาพ
  static uint32_t lastTouch = 0;
  if (!otaOn && (mode != "return" || millis() - lastTouch >= 33)) { lastTouch = millis(); touchLoop(); }
  batLoop();
  static uint32_t lastDraw = 0;
  if (millis() - lastDraw > 60) {
    lastDraw = millis();
    draw();
  }
  if (bright != savedBright) { savedBright = bright; prefs.putInt("bright", bright); }
}
