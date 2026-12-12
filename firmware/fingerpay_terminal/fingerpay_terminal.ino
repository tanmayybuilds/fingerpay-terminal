// ============================================================
//  FingerPay terminal firmware (ESP8266 NodeMCU — verified hardware wiring)
//  Card (RC522) + fingerprint (R307S) + 16x2 I2C LCD + active-LOW buzzer [+ relay]
//
//  Verified bench wiring:
//    LCD backpack  SDA -> D3 (GPIO0)   SCL -> D4 (GPIO2)   VCC -> VU (5V)   GND -> G
//    RC522         SCK -> D5  MISO -> D6  MOSI -> D7  SS -> D8  RST -> 3V3  3.3V -> 3V3  GND -> G
//    R307S         1/red -> VU (5V)  2 -> GND  3/yellow TX -> D2 (GPIO4)  4/green RX -> D1 (GPIO5)
//    Buzzer        + -> 3V3 (NOT 5V!)  - -> G  S -> D0 (GPIO16) [active-LOW]
//    Relay (opt.)  IN -> RX (GPIO3)    VCC -> VU (5V)
// ============================================================

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecureBearSSL.h>
#include <time.h>
#include <WiFiUdp.h>
#include <SoftwareSerial.h>
#include <SPI.h>
#include <MFRC522.h>
#include <Adafruit_Fingerprint.h>
#include <ArduinoJson.h>
#include "config.h"
#include "CheckedReplies.h"
#include "LcdI2C.h"
#include "CloudTrust.h"

// ---------------- pins (verified NodeMCU V3 hardware wiring)
const uint8_t PIN_SDA = 0, PIN_SCL = 2;        // D3, D4 (I2C LCD)
const uint8_t PIN_RFID_SS = 15;                // D8 (RC522 SPI SS)
const uint8_t PIN_FP_RX = 4, PIN_FP_TX = 5;    // D2 <- R307S TX, D1 -> R307S RX
const uint8_t PIN_BUZZER = 16;                 // D0 (active-LOW buzzer)
const uint8_t PIN_RELAY = 3;                   // RX (only if USE_RELAY)

LcdI2C lcd;
MFRC522 rfid(PIN_RFID_SS, MFRC522::UNUSED_PIN); // RST wired to 3V3: soft reset
SoftwareSerial fpSerial(PIN_FP_RX, PIN_FP_TX);
CheckedReplies checkedFp(fpSerial);
Adafruit_Fingerprint finger((Stream *)&checkedFp, 0);

bool fingerOk = false, rfidOk = false;
bool buzzerMuted = (BUZZER_MUTED != 0);
bool bootSynced = false;
String lastSyncedIds = "?";
String serialCmd;
String serverUrl = SERVER_URL;
BearSSL::WiFiClientSecure cloudClient;
BearSSL::Session cloudSession;
WiFiClient lanClient;
HTTPClient apiHttp;
unsigned long lastCloudLog = 0;
unsigned long cloudRequests = 0;
bool paymentFingerNeedsLift = false;

bool usesCloud() { return serverUrl.startsWith("https://"); }

bool cloudClockReady() {
  // Certificate dates are checked against SNTP time, never bypassed.
  return time(nullptr) >= 1704067200; // 2024-01-01
}

// ================================================================ display
enum {
  G_CHECK = TerminalArt::Check,
  G_CROSS = TerminalArt::Cross,
  G_CARD = TerminalArt::Card,
  G_FINGER = TerminalArt::Finger
};
using TerminalArt::Prompt;

String shown1, shown2;
int8_t shownGlyph = -2;

void show(String a, String b = "", int8_t glyph = -1) {
  a = a.substring(0, 16);
  b = b.substring(0, 16);
  if (a == shown1 && b == shown2 && glyph == shownGlyph) return;
  shown1 = a; shown2 = b; shownGlyph = glyph;
  lcd.showLines(a, b, glyph);
  Serial.printf("[LCD] %-16s | %s\n", a.c_str(), b.c_str());
}

void showGlyph(uint8_t g, String a, String b = "") {
  show(" " + a, b, (int8_t)g);
}

void showAnimation(const TerminalArt::Frame &frame) {
  // An animation supersedes the last static message. Suppress serial logs for
  // individual frames and let static messages continue to log as before.
  shownGlyph = -2;
  lcd.showFrame(frame);
}

String lcdPaymentAmount;
Prompt lcdPaymentPrompt = Prompt::Both;
bool lcdSecondFactor = false;
unsigned long lcdPaymentStarted = 0;
unsigned long lcdPaymentFrame = 0;

void showPaymentFrame(bool force = false) {
  const unsigned long phase = (millis() - lcdPaymentStarted) / 220;
  if (!force && phase == lcdPaymentFrame) return;
  lcdPaymentFrame = phase;
  showAnimation(TerminalArt::payment(lcdPaymentAmount.c_str(), lcdPaymentPrompt, lcdSecondFactor, phase));
}

void setPaymentPrompt(Prompt prompt, bool force = false) {
  if (!force && prompt == lcdPaymentPrompt) return;
  lcdPaymentPrompt = prompt;
  lcdPaymentStarted = millis();
  showPaymentFrame(true);
}

// ================================================================ sound + relay
const int BUZ_OFF_LVL = BUZZER_ACTIVE_LOW ? 255 : 0;
const int BUZ_ON_LVL  = BUZZER_ACTIVE_LOW
  ? (255 - ((255 * BUZZER_MAX_PCT) / 100))
  : ((255 * BUZZER_MAX_PCT) / 100);

void buzzerSilence() {
  analogWrite(PIN_BUZZER, BUZ_OFF_LVL);
  digitalWrite(PIN_BUZZER, BUZZER_ACTIVE_LOW ? HIGH : LOW);
}

void pollSerialCmds() {
#if !USE_RELAY
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      if (serialCmd == "BUZZER OFF" || serialCmd == "BUZZER STOP") {
        buzzerMuted = true; buzzerSilence();
        Serial.println(F("BUZZER_STATE STOPPED"));
      } else if (serialCmd == "BUZZER ON" || serialCmd == "BUZZER START") {
        buzzerMuted = false;
        Serial.println(F("BUZZER_STATE RUNNING"));
      } else if (serialCmd == "BUZZER STATUS") {
        Serial.println(F("BUZZER_CONTROL READY"));
        Serial.printf("BUZZER_STATE %s\n", buzzerMuted ? "STOPPED" : "RUNNING");
      } else if (serialCmd == "FP_PROBE") {
        // Test 0x32 AutoIdentify (1:N ID=0xFFFF, Param=0x0004) + 0x30 Cancel
        uint8_t aiData[] = {0x32, 0x03, 0xFF, 0xFF, 0x00, 0x04};
        Adafruit_Fingerprint_Packet aiPkt(FINGERPRINT_COMMANDPACKET, sizeof(aiData), aiData);
        checkedFp.prepare();
        unsigned long t0 = millis();
        finger.writeStructuredPacket(aiPkt);
        uint8_t ack0 = finger.getStructuredPacket(&aiPkt, 800);
        Serial.printf("AI start ack=%u ms=%lu data=%02X %02X\n", ack0, millis() - t0, aiPkt.data[0], aiPkt.data[1]);
        uint8_t cData[] = {0x30};
        Adafruit_Fingerprint_Packet cPkt(FINGERPRINT_COMMANDPACKET, 1, cData);
        checkedFp.prepare();
        finger.writeStructuredPacket(cPkt);
        uint8_t ackC = finger.getStructuredPacket(&cPkt, 800);
        Serial.printf("AI cancel ack=%u ms=%lu code=0x%02X\n", ackC, millis() - t0, cPkt.data[0]);
      }
      serialCmd = "";
    } else if (serialCmd.length() < 32) {
      serialCmd += c;
    } else {
      serialCmd = "";
    }
  }
#endif
}

void beep(int freq, int ms) {
  (void)freq;
  if (buzzerMuted) return;
#if BUZZER_PASSIVE
  tone(PIN_BUZZER, freq, ms); delay(ms); noTone(PIN_BUZZER);
#else
  analogWrite(PIN_BUZZER, BUZ_ON_LVL);
  delay(ms);
#endif
  buzzerSilence();
}

void soundTap()     { beep(2400, 30); }
void soundSuccess() { beep(1568, 35); if (!buzzerMuted) delay(25); beep(2093, 35); if (!buzzerMuted) delay(25); beep(2637, 55); }
void soundError()   { beep(400, 65); if (!buzzerMuted) delay(45); beep(300, 75); }
void soundNext()    { beep(1800, 25); }

void relay(bool on) {
#if USE_RELAY
  digitalWrite(PIN_RELAY, (on ^ RELAY_ACTIVE_LOW) ? HIGH : LOW);
#else
  (void)on;
#endif
}

// ================================================================ network
void prepareCloud() {
  if (!usesCloud()) return;
  static BearSSL::X509List roots(CLOUD_TRUST_ANCHORS);
  cloudClient.setTrustAnchors(&roots);
  cloudClient.setSession(&cloudSession);
  cloudClient.setTimeout(12000);
  cloudClient.setNoDelay(true);
  lanClient.setNoDelay(true);
  configTime(0, 0, "time.cloudflare.com", "pool.ntp.org", "time.google.com");
  unsigned long started = millis();
  showAnimation(TerminalArt::idle("Syncing clock", 0));
  while (!cloudClockReady() && millis() - started < 20000) {
    showAnimation(TerminalArt::idle("Syncing clock", (millis() - started) / 300));
    pollSerialCmds(); delay(100); yield();
  }
  Serial.printf("CLOUD TLS: clock=%s heap=%u\n", cloudClockReady() ? "READY" : "WAITING", ESP.getFreeHeap());
}

void connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  showAnimation(TerminalArt::idle("Joining Wi-Fi", 0));
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED) {
    pollSerialCmds();
    showAnimation(TerminalArt::idle("Joining Wi-Fi", (millis() - t0) / 300));
    delay(250);
    if (millis() - t0 > 20000) {
      show("Wi-Fi failed", "Check config.h");
      soundError();
      delay(3000);
      t0 = millis();
    }
  }
  Serial.printf("Wi-Fi OK, IP %s\n", WiFi.localIP().toString().c_str());
}

bool discoverServer() {
  if (usesCloud()) return false; // A cloud terminal must never fall back to LAN discovery.
  if (WiFi.status() != WL_CONNECTED) return false;
  WiFiUDP udp;
  if (!udp.begin(0)) return false;
  IPAddress bcast(255, 255, 255, 255);
  udp.beginPacket(bcast, 41234);
  udp.print(F("FINGERPAY_DISCOVER"));
  udp.endPacket();

  unsigned long t0 = millis();
  while (millis() - t0 < 700) {
    int n = udp.parsePacket();
    if (n > 0) {
      char buf[96];
      int len = udp.read(buf, sizeof(buf) - 1);
      if (len > 0) {
        buf[len] = '\0';
        String msg(buf);
        msg.trim();
        if (msg.startsWith("FINGERPAY_URL ")) {
          String found = msg.substring(14);
          found.trim();
          if (found.startsWith("http://")) {
            if (found != serverUrl) {
              serverUrl = found;
              Serial.printf("Discovered server: %s\n", serverUrl.c_str());
            }
            udp.stop();
            return true;
          }
        }
      }
    }
    delay(20);
    yield();
  }
  udp.stop();
  return false;
}

int api(const char *method, const String &path, const String &body, JsonDocument &out) {
  if (WiFi.status() != WL_CONNECTED) return -100;
  if (usesCloud() && !cloudClockReady()) return -102;
  WiFiClient &client = usesCloud() ? (WiFiClient &)cloudClient : lanClient;
  HTTPClient &http = apiHttp;
  int code = -1;
  for (uint8_t attempt = 0; attempt < 2; ++attempt) {
    http.setTimeout(usesCloud() ? 10000 : 5000);
    if (!http.begin(client, serverUrl + path)) return -101;
    http.setReuse(true); // Reuse TLS/TCP between polls on the fixed cloud host.
    http.addHeader("X-Terminal-Key", TERMINAL_KEY);
    unsigned long requestStarted = millis();
    if (strcmp(method, "POST") == 0) {
      http.addHeader("Content-Type", "application/json");
      code = http.POST(body);
    } else {
      code = http.GET();
    }
    out.clear();
    if (code > 0) {
      // Read the decoded body: a raw socket stream may still contain HTTP chunk framing.
      String response = http.getString();
      DeserializationError err = deserializeJson(out, response);
      if (err) {
        Serial.printf("API JSON error: %s\n", err.c_str());
        code = -103;
      }
    }
    if (usesCloud()) ++cloudRequests;
    if (usesCloud() && (cloudRequests <= 5 || code != 200 || millis() - lastCloudLog > 30000)) {
      Serial.printf("CLOUD HTTP=%d request=%lu ms=%lu heap=%u\n", code, cloudRequests, millis() - requestStarted, ESP.getFreeHeap());
      if (code < 0) {
        char error[100]; cloudClient.getLastSSLError(error, sizeof(error));
        Serial.printf("CLOUD TLS detail: %s\n", error);
      }
      lastCloudLog = millis();
    }
    http.end();
    if (code > 0 || attempt > 0) break;
    // Closed keep-alive socket (e.g. HTTP -5): drop socket and reconnect immediately once.
    client.stop();
    yield();
  }
  return code;
}

// ================================================================ inputs
String lastUid; unsigned long lastUidAt = 0;

bool readCard(String &uid) {
  if (!rfidOk || !rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) return false;
  uid = "";
  for (byte i = 0; i < rfid.uid.size; i++) {
    char b[4]; snprintf(b, sizeof b, i ? ":%02X" : "%02X", rfid.uid.uidByte[i]); uid += b;
  }
  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();
  if (uid == lastUid && millis() - lastUidAt < 1500) return false;
  lastUid = uid; lastUidAt = millis();
  return true;
}

enum FpOp {
  FP_GET_IMAGE   = 0,
  FP_IMG_TO_TZ   = 1,
  FP_SEARCH      = 2,
  FP_REG_MODEL   = 3,
  FP_STORE       = 4,
  FP_LOAD        = 5,
  FP_DELETE      = 6,
  FP_EMPTY       = 7,
  FP_COUNT       = 8,
  FP_FAST_SEARCH = 9,
};

uint8_t fpStep(uint8_t op, uint16_t arg = 1) {
  uint8_t status = FINGERPRINT_PACKETRECIEVEERR;
  for (uint8_t attempt = 0; attempt < 3; ++attempt) {
    checkedFp.prepare();
    unsigned long t0 = millis();
    switch (op) {
      case FP_GET_IMAGE:   status = finger.getImage(); break;
      case FP_IMG_TO_TZ:   status = finger.image2Tz((uint8_t)arg); break;
      case FP_SEARCH:      status = finger.fingerSearch(); break;
      case FP_FAST_SEARCH: status = finger.fingerFastSearch(); break;
      case FP_REG_MODEL:   status = finger.createModel(); break;
      case FP_STORE:       status = finger.storeModel(arg); break;
      case FP_LOAD:        status = finger.loadModel(arg); break;
      case FP_DELETE:      status = finger.deleteModel(arg); break;
      case FP_EMPTY:       status = finger.emptyDatabase(); break;
      default:             status = finger.getTemplateCount(); break;
    }
    if (status != FINGERPRINT_PACKETRECIEVEERR) return status;
    Serial.printf("FP_RETRY op=%u att=%u ms=%lu crc=%lu hdr=%lu\n",
                  op, attempt + 1, millis() - t0, checkedFp.badChecksum, checkedFp.badHeader);
    delay(20); yield();
  }
  return status;
}

void waitFingerRemoved(unsigned long ms = 5000) {
  unsigned long t0 = millis();
  while (fingerOk && fpStep(FP_GET_IMAGE) != FINGERPRINT_NOFINGER && millis() - t0 < ms) {
    pollSerialCmds();
    delay(60);
    yield();
  }
}

// Wait for a finger, let it settle flat onto the optical prism, and extract features
// into `tzSlot` (1 or 2). Retries unclear touches cleanly instead of aborting on the first graze.
bool captureIntoBuffer(uint8_t tzSlot, unsigned long timeoutMs, const String &title, const String &prompt) {
  unsigned long t0 = millis();
  while (millis() - t0 < timeoutMs) {
    pollSerialCmds();
    uint8_t img = fpStep(FP_GET_IMAGE);
    if (img == FINGERPRINT_NOFINGER) { delay(60); yield(); continue; }
    if (img != FINGERPRINT_OK) {
      Serial.printf("FP getImage err=0x%02X\n", img);
      delay(100); yield(); continue;
    }
    // Let the finger flatten onto the prism before grabbing the actual frame to extract
    delay(120);
    img = fpStep(FP_GET_IMAGE);
    if (img == FINGERPRINT_NOFINGER) { delay(50); continue; }
    if (img != FINGERPRINT_OK) { delay(80); continue; }

    uint8_t tz = fpStep(FP_IMG_TO_TZ, tzSlot);
    if (tz == FINGERPRINT_OK) return true;

    Serial.printf("FP image2Tz(%u) unclear=0x%02X, retrying...\n", tzSlot, tz);
    showGlyph(G_FINGER, title, "Press flat...");
    delay(180);
    showGlyph(G_FINGER, title, prompt);
    yield();
  }
  return false;
}

// -2 = no finger, -3 = unclear/busy (keep holding), -1 = not matched, >0 = matched slot ID.
int readFinger(unsigned long waitStartedMs, uint16_t &noFingerCount) {
  if (!fingerOk) return -2;
  unsigned long tImg0 = millis();
  uint8_t r = fpStep(FP_GET_IMAGE);
  unsigned long tImg = millis() - tImg0;
  if (r == FINGERPRINT_NOFINGER) { ++noFingerCount; return -2; }
  if (r != FINGERPRINT_OK) {
    Serial.printf("FP getImage fail=0x%02X ms=%lu\n", r, tImg);
    return -3;
  }

  // Instant feedback the moment the optical sensor sees a finger (~230 ms).
  soundTap();
  setPaymentPrompt(Prompt::Scan);

  for (uint8_t tries = 0; tries < 2; ++tries) {
    if (tries > 0) {
      delay(45); yield();
      tImg0 = millis();
      r = fpStep(FP_GET_IMAGE);
      tImg = millis() - tImg0;
      if (r == FINGERPRINT_NOFINGER) return -2;
      if (r != FINGERPRINT_OK) continue;
    }
    unsigned long tTz0 = millis();
    uint8_t tz = fpStep(FP_IMG_TO_TZ, 1);
    unsigned long tTz = millis() - tTz0;
    if (tz == FINGERPRINT_OK) {
      setPaymentPrompt(Prompt::CheckFinger);
      unsigned long tSr0 = millis();
      uint8_t sr = fpStep(FP_FAST_SEARCH);
      unsigned long tSr = millis() - tSr0;
      if (sr == FINGERPRINT_OK) {
        Serial.printf("FINGER MATCH #%u conf=%u (img=%lums tz=%lums search=%lums polls=%u wait=%lums)\n",
                      finger.fingerID, finger.confidence, tImg, tTz, tSr, noFingerCount, millis() - waitStartedMs);
        return finger.fingerID;
      }
      if (sr == FINGERPRINT_NOTFOUND) {
        Serial.printf("FINGER NO MATCH (img=%lums tz=%lums search=%lums polls=%u wait=%lums)\n",
                      tImg, tTz, tSr, noFingerCount, millis() - waitStartedMs);
        return -1;
      }
      Serial.printf("FP search err=0x%02X (img=%lums tz=%lums search=%lums)\n", sr, tImg, tTz, tSr);
    } else {
      Serial.printf("FP image2Tz unclear=0x%02X (img=%lums tz=%lums)\n", tz, tImg, tTz);
    }
  }
  return -3;
}

void startAutoIdentify() {
  uint8_t aiData[] = {0x32, 0x03, 0xFF, 0xFF, 0x00, 0x00};
  Adafruit_Fingerprint_Packet aiPkt(FINGERPRINT_COMMANDPACKET, sizeof(aiData), aiData);
  checkedFp.prepare();
  finger.writeStructuredPacket(aiPkt);
}

void stopAutoIdentify() {
  uint8_t cData[] = {0x30};
  Adafruit_Fingerprint_Packet cPkt(FINGERPRINT_COMMANDPACKET, 1, cData);
  checkedFp.prepare();
  finger.writeStructuredPacket(cPkt);
  finger.getStructuredPacket(&cPkt, 250);
  checkedFp.prepare();
}

// Non-blocking AutoIdentify packet reader: -2 = waiting, -3 = restart/unclear, -1 = no match, >0 = matched ID.
int pollAutoIdentify(unsigned long waitStartedMs, bool &aiActive) {
  if (!checkedFp.available()) return -2;
  uint8_t dummy = 0;
  Adafruit_Fingerprint_Packet pkt(0, 0, &dummy);
  if (finger.getStructuredPacket(&pkt, 50) != FINGERPRINT_OK || pkt.type != FINGERPRINT_ACKPACKET) return -2;
  uint8_t code = pkt.data[0];
  uint8_t step = pkt.length >= 4 ? pkt.data[1] : 0;
  uint16_t id = pkt.length >= 6 ? ((uint16_t(pkt.data[2]) << 8) | pkt.data[3]) : 0xFFFF;
  uint16_t score = pkt.length >= 8 ? ((uint16_t(pkt.data[4]) << 8) | pkt.data[5]) : 0;
  Serial.printf("AI pkt code=0x%02X step=0x%02X id=%u score=%u wait=%lums\n",
                code, step, id, score, millis() - waitStartedMs);

  if (code == 0x00) {
    if (step == 0x01) {
      soundTap();
      setPaymentPrompt(Prompt::Scan);
      return -2;
    }
    if (step == 0x05 || (id > 0 && id != 0xFFFF)) {
      aiActive = false;
      return (int)id;
    }
    return -2;
  }
  aiActive = false;
  if (code == FINGERPRINT_NOTFOUND) {
    soundTap();
    return -1;
  }
  if (code == 0x06 || code == 0x07 || code == 0x15 || code == 0x17) return -3;
  if (code == 0x26 || code == 0x02) return -2; // timeout/no-finger -> restart AutoIdentify
  return -4; // unsupported/bad-param -> fallback to classic getImage+fastSearch
}

char waitFactor(bool wantCard, bool wantFinger, long payId, String &uid, int &fid) {
  unsigned long t0 = millis(), lastCheck = millis(), lastHint = 0, lastRfid = 0;
  uint16_t noFingerCount = 0;
  bool aiActive = false, useClassic = false;
  uint8_t aiErrors = 0;
  const Prompt inputPrompt = wantCard && wantFinger ? Prompt::Both : wantCard ? Prompt::Card : Prompt::Finger;
  while (millis() - t0 < AUTH_TIMEOUT_MS) {
    pollSerialCmds();
    if (wantCard && millis() - lastRfid >= 50) {
      lastRfid = millis();
      if (readCard(uid)) {
        if (aiActive) stopAutoIdentify();
        soundTap();
        return 'c';
      }
    }
    if (wantFinger && paymentFingerNeedsLift) {
      if (fpStep(FP_GET_IMAGE) == FINGERPRINT_NOFINGER) {
        paymentFingerNeedsLift = false;
        setPaymentPrompt(inputPrompt);
      } else {
        setPaymentPrompt(Prompt::Lift);
      }
    }
    if (wantFinger && !paymentFingerNeedsLift) {
      int f = -2;
      if (!useClassic) {
        if (!aiActive) {
          if (lcdPaymentPrompt == Prompt::Scan) setPaymentPrompt(inputPrompt);
          startAutoIdentify();
          aiActive = true;
        }
        f = pollAutoIdentify(t0, aiActive);
        if (f == -4) {
          if (++aiErrors >= 2) { useClassic = true; Serial.println(F("AI fallback -> classic scan")); }
          f = -2;
        }
      } else {
        f = readFinger(t0, noFingerCount);
      }
      if (f == -3) {
        if (millis() - lastHint > 1200) {
          setPaymentPrompt(Prompt::Hold);
          lastHint = millis();
        }
      } else if (f != -2) {
        paymentFingerNeedsLift = true;
        fid = f;
        return 'f';
      } else if (useClassic && lcdPaymentPrompt == Prompt::Scan) {
        setPaymentPrompt(inputPrompt);
      }
    }
    if (millis() - lastCheck > 12000) {
      lastCheck = millis();
      JsonDocument p;
      if (api("GET", "/api/terminal/poll", "", p) == 200) {
        String cmd = p["cmd"] | "";
        if (cmd == "idle" || (cmd == "pay" && (long)(p["id"] | 0) != payId)) {
          if (aiActive) stopAutoIdentify();
          return 'x';
        }
      }
    }
    showPaymentFrame();
    delay(5);
    yield();
  }
  if (aiActive) stopAutoIdentify();
  return 't';
}

// Keep R307S flash templates in 1:1 sync with the server's active customer finger_ids.
void syncFingers(JsonArray ids) {
  if (!fingerOk) return;
  String key;
  bool keep[128] = {false};
  int maxId = 0;
  for (JsonVariant v : ids) {
    int id = v | 0;
    if (id >= 1 && id <= 127) {
      keep[id] = true;
      if (id > maxId) maxId = id;
      key += String(id) + ",";
    }
  }
  if (bootSynced && key == lastSyncedIds) return;

  if (ids.size() == 0) {
    if (fpStep(FP_COUNT) == FINGERPRINT_OK && finger.templateCount > 0) {
      if (fpStep(FP_EMPTY) == FINGERPRINT_OK) {
        Serial.println(F("SYNC: wiped stale R307S templates (0 enrolled in DB)"));
      }
    }
  } else {
    int limit = maxId < 16 ? 16 : maxId;
    for (int s = 1; s <= limit; ++s) {
      if (!keep[s] && fpStep(FP_LOAD, (uint16_t)s) == FINGERPRINT_OK) {
        if (fpStep(FP_DELETE, (uint16_t)s) == FINGERPRINT_OK) {
          Serial.printf("SYNC: deleted stale R307S slot #%d\n", s);
        }
      }
    }
  }
  bootSynced = true;
  lastSyncedIds = key;
}

// ================================================================ flows
void showPaymentResult(const char *title, const String &detail) {
  showAnimation(TerminalArt::outcome(false, title, detail.c_str(), 0));
  Serial.printf("[LCD] %s | %s\n", title, detail.c_str());
}

void holdApproval(const String &receipt, const String &balance, unsigned long started, unsigned long duration) {
  const unsigned long holdStarted = millis();
  while (millis() - holdStarted < duration) {
    const unsigned long elapsed = millis() - started;
    const String &detail = elapsed < 1000 || !balance.length() ? receipt : balance;
    showAnimation(TerminalArt::outcome(true, "PAYMENT PAID", detail.c_str(), elapsed / 180));
    const unsigned long held = millis() - holdStarted;
    if (held < duration) delay(min(20UL, duration - held));
  }
}

void handlePay(JsonDocument &cmd) {
  long id = cmd["id"] | 0;
  String amount = cmd["amount"] | "?";
  lastUid = "";
  Serial.printf("PAY #%ld Rs %s\n", id, amount.c_str());
  lcdPaymentAmount = amount;
  lcdSecondFactor = false;
  setPaymentPrompt(Prompt::Both, true);
  soundNext();
  bool wantCard = true, wantFinger = true;

  while (true) {
    String uid; int fid = -1;
    char got = waitFactor(wantCard, wantFinger, id, uid, fid);
    if (got == 't') {
      JsonDocument r; api("POST", "/api/terminal/pay/" + String(id) + "/timeout", "{}", r);
      showPaymentResult("TIMED OUT", "Request expired"); soundError(); delay(2000); return;
    }
    if (got == 'x') { showPaymentResult("CANCELLED", "Payment stopped"); soundError(); delay(1500); return; }

    String body;
    if (got == 'c') { setPaymentPrompt(Prompt::CheckCard); body = "{\"method\":\"card\",\"uid\":\"" + uid + "\"}"; }
    else            { setPaymentPrompt(Prompt::CheckFinger); body = "{\"method\":\"finger\",\"finger_id\":" + String(fid) + "}"; }

    JsonDocument r;
    int code = api("POST", "/api/terminal/pay/" + String(id) + "/auth", body, r);
    if (code != 200) { showPaymentResult("SERVER ERROR", "HTTP " + String(code)); soundError(); delay(2000); return; }

    String status = r["status"] | "";
    if (status == "next") {
      String need = r["need"] | "";
      wantCard = need == "card"; wantFinger = need == "finger";
      lcdSecondFactor = true;
      setPaymentPrompt(wantCard ? Prompt::Card : Prompt::Finger, true);
      soundNext();
      continue;
    }
    if (status == "paid") {
      const String receipt = "Rs " + amount;
      const char *rawBalance = r["balance"] | "";
      const String balance = *rawBalance ? "Bal Rs " + String(rawBalance) : String();
      const unsigned long started = millis();
      showAnimation(TerminalArt::outcome(true, "PAYMENT PAID", receipt.c_str(), 0));
      Serial.printf("[LCD] PAYMENT PAID | %s\n", receipt.c_str());
      soundSuccess();
      relay(true); holdApproval(receipt, balance, started, RELAY_ON_MS); relay(false);
      if (RELAY_ON_MS < 2000) holdApproval(receipt, balance, started, 2000 - RELAY_ON_MS);
      return;
    }
    String reason = r["reason"] | (r["error"] | "Declined");
    const char *title = reason == "Cancelled" ? "CANCELLED" : reason == "Timed out" ? "TIMED OUT" : "DECLINED";
    showPaymentResult(title, reason);
    soundError(); delay(2000);
    return;
  }
}

void reportEnroll(long id, bool ok, const String &extraJson) {
  JsonDocument r;
  String body = ok ? "{\"ok\":true" + extraJson + "}" : "{\"ok\":false" + extraJson + "}";
  api("POST", "/api/terminal/enroll/" + String(id), body, r);
}

void enrollCard(long id, const String &name) {
  showGlyph(G_CARD, "Card: " + name, "Tap card now");
  soundNext();
  unsigned long t0 = millis();
  String uid;
  while (millis() - t0 < ENROLL_TIMEOUT_MS) {
    pollSerialCmds();
    if (readCard(uid)) {
      soundTap();
      JsonDocument r;
      api("POST", "/api/terminal/enroll/" + String(id), "{\"ok\":true,\"card_uid\":\"" + uid + "\"}", r);
      if (r["ok"] | false) { showGlyph(G_CHECK, "Card linked!", uid); soundSuccess(); }
      else { showGlyph(G_CROSS, "Link failed", r["reason"] | "Try again"); soundError(); }
      delay(2500);
      return;
    }
    delay(50); yield();
  }
  reportEnroll(id, false, ",\"reason\":\"Timed out\"");
  showGlyph(G_CROSS, "Timed out", ""); soundError(); delay(2000);
}

void enrollFinger(long id, int slot, const String &name) {
  if (!fingerOk) { reportEnroll(id, false, ",\"reason\":\"No sensor\""); show("Finger sensor", "not found"); soundError(); delay(2500); return; }

  String t1 = "Enrol " + name, p1 = "Place finger";
  showGlyph(G_FINGER, t1, p1);
  soundNext();
  if (!captureIntoBuffer(1, ENROLL_TIMEOUT_MS, t1, p1)) {
    reportEnroll(id, false, ",\"reason\":\"Timed out\"");
    showGlyph(G_CROSS, "Timed out", ""); soundError(); delay(2000); return;
  }
  soundTap();
  show("Lift finger", "Wait...");
  waitFingerRemoved(8000);
  delay(350); // clear optical residual before Pass 2

  String t2 = "Same finger", p2 = "Place again";
  showGlyph(G_FINGER, t2, p2);
  soundNext();
  if (!captureIntoBuffer(2, ENROLL_TIMEOUT_MS, t2, p2)) {
    reportEnroll(id, false, ",\"reason\":\"Timed out\"");
    showGlyph(G_CROSS, "Timed out", ""); soundError(); delay(2000); return;
  }
  soundTap();

  uint8_t mk = fpStep(FP_REG_MODEL);
  if (mk != FINGERPRINT_OK) {
    Serial.printf("ENROLL createModel err=0x%02X\n", mk);
    reportEnroll(id, false, ",\"reason\":\"Prints differ\"");
    showGlyph(G_CROSS, "Prints differ", "Use same finger"); soundError();
    waitFingerRemoved(5000); delay(2500); return;
  }
  if (fpStep(FP_STORE, (uint16_t)slot) != FINGERPRINT_OK || fpStep(FP_LOAD, (uint16_t)slot) != FINGERPRINT_OK) {
    reportEnroll(id, false, ",\"reason\":\"Store failed\"");
    showGlyph(G_CROSS, "Store failed", ""); soundError();
    waitFingerRemoved(5000); delay(2500); return;
  }

  Serial.printf("ENROLLED slot=%d (%s) verified\n", slot, name.c_str());
  lastSyncedIds = "?"; // refresh sync signature
  reportEnroll(id, true, "");
  showGlyph(G_CHECK, "Saved!", "Finger #" + String(slot));
  soundSuccess();
  waitFingerRemoved(5000);
  delay(2000);
}

// ================================================================ setup / loop
void setup() {
  digitalWrite(PIN_BUZZER, BUZZER_ACTIVE_LOW ? HIGH : LOW);
  pinMode(PIN_BUZZER, OUTPUT);
  analogWriteRange(255);
  analogWriteFreq(4000);
  buzzerSilence();

#if USE_RELAY
  Serial.begin(115200, SERIAL_8N1, SERIAL_TX_ONLY);
  pinMode(PIN_RELAY, OUTPUT); relay(false);
#else
  Serial.begin(115200);
#endif
  serialCmd.reserve(32);
  delay(300);
  Serial.println("\n\nFingerPay terminal starting");
  Serial.println(F("BUZZER_CONTROL READY"));
  Serial.printf("BUZZER_STATE %s\n", buzzerMuted ? "STOPPED" : "RUNNING");

  lcd.begin(PIN_SDA, PIN_SCL, LCD_I2C_ADDR);
  for (uint8_t i = 0; i < 8; ++i) lcd.createChar(i, TerminalArt::GLYPHS[i]);
  showAnimation(TerminalArt::idle("Starting up", 0));
  soundSuccess();

  SPI.begin();
  rfid.PCD_Init();
  rfid.PCD_AntennaOn();
  byte v = rfid.PCD_ReadRegister(MFRC522::VersionReg);
  rfidOk = !(v == 0x00 || v == 0xFF);
  Serial.printf("RC522 version 0x%02X -> %s\n", v, rfidOk ? "OK" : "NOT FOUND");

  fpSerial.begin(FINGERPRINT_BAUD);
  finger.begin(FINGERPRINT_BAUD);
  checkedFp.prepare();
  fingerOk = finger.verifyPassword();
  if (fingerOk) {
    fpStep(FP_COUNT);
    checkedFp.prepare();
    finger.getParameters();
    Serial.printf("R307S OK, %d prints stored, security=%u baud=%u pkt=%u\n",
                  finger.templateCount, finger.security_level, finger.baud_rate, finger.packet_len);
  } else {
    Serial.println("R307S NOT FOUND");
  }

  show(String("Card ") + (rfidOk ? "OK" : "ERR") + "  Fngr " + (fingerOk ? "OK" : "ERR"),
       fingerOk ? String(finger.templateCount) + " prints saved" : "check wiring");
  if (!rfidOk || !fingerOk) soundError();
  delay(2000);

  connectWifi();
  prepareCloud();
  discoverServer();
  show("Wi-Fi OK", WiFi.localIP().toString());
  delay(1200);
}

unsigned long lastPoll = 0;
String shopName;
int serverFailures = 0;
bool idleScreen = false;
unsigned long idleFrame = 0;

void showIdleAnimation(bool force = false) {
  const unsigned long phase = millis() / 300;
  if (!force && phase == idleFrame) return;
  idleFrame = phase;
  showAnimation(TerminalArt::idle(shopName.c_str(), phase));
}

void loop() {
  pollSerialCmds();
  if (WiFi.status() != WL_CONNECTED) idleScreen = false;
  connectWifi();
  if (paymentFingerNeedsLift && fingerOk && fpStep(FP_GET_IMAGE) == FINGERPRINT_NOFINGER) {
    paymentFingerNeedsLift = false;
  }
  if (idleScreen) showIdleAnimation();
  if (millis() - lastPoll < POLL_MS) { delay(15); return; }
  lastPoll = millis();

  JsonDocument cmd;
  int code = api("GET", "/api/terminal/poll", "", cmd);
  if (code != 200) {
    idleScreen = false;
    serverFailures++;
    if (code != 401 && (serverFailures == 2 || serverFailures % 5 == 0)) discoverServer();
    if (serverFailures >= 3) {
      String host = serverUrl.startsWith("http://") ? serverUrl.substring(7) : serverUrl;
      show(code == 401 ? "Bad terminal key" : "No server", code == 401 ? "Check config.h" : host);
    }
    return;
  }
  serverFailures = 0;

  String c = cmd["cmd"] | "";
  if (c == "pay") {
    idleScreen = false;
    handlePay(cmd);
  } else if (c == "enroll") {
    idleScreen = false;
    long id = cmd["id"] | 0;
    String kind = cmd["kind"] | "";
    String name = cmd["name"] | "";
    if (kind == "card") enrollCard(id, name);
    else enrollFinger(id, cmd["finger_id"] | 0, name);
  } else {
    if (cmd["finger_ids"].is<JsonArray>()) syncFingers(cmd["finger_ids"].as<JsonArray>());
    String venue = cmd["merchant"] | "";
    const bool changed = !idleScreen || shopName != venue;
    shopName = venue;
    idleScreen = true;
    showIdleAnimation(changed);
    if (changed) Serial.printf("[LCD] FingerPay | %s\n", shopName.length() ? shopName.c_str() : "Ready to pay");
  }
}
