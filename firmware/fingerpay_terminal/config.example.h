// ============================================================
//  FingerPay terminal (ESP8266 NodeMCU): settings.
//  Copy this file to config.h, then edit it before uploading.
//  config.h is git-ignored: never commit your Wi-Fi password.
// ============================================================
#pragma once

// ---- Wi-Fi (same network as the laptop running the server) ----
#define WIFI_SSID "YOUR_WIFI_NAME"
#define WIFI_PASSWORD "YOUR_WIFI_PASSWORD"

// ---- Server ----
// The address the server prints. On local Wi-Fi the terminal can also find the server by itself.
// An https:// address works too, with a certificate from Let's Encrypt; discovery is then off.
#define SERVER_URL "http://192.168.1.10:3000"
// Copy it from the Admin page, under connection settings.
#define TERMINAL_KEY "PASTE_FROM_ADMIN_PAGE"

// ---- I2C LCD (16x2 with PCF8574 backpack) ----
#define LCD_I2C_ADDR                                                           \
  0x27 // if the screen stays blank, try 0x3F (the serial log scans and prints
       // the address)

// ---- Fingerprint sensor ----
// The tested R307S now retains 9600 baud in its own flash settings.
#define FINGERPRINT_BAUD 9600

// ---- Buzzer on D0 ----
// 1 = passive buzzer (plays tones), 0 = active buzzer (just on/off beeps)
#define BUZZER_PASSIVE 0 // sounds on a steady signal = active buzzer
// 1 = module sounds when its pin is LOW (as tested), 0 = sounds when
// HIGH
#define BUZZER_ACTIVE_LOW 1
#define BUZZER_MAX_PCT 70 // cap active-LOW buzzer duty cycle at <= 70%
#define BUZZER_MUTED 0   // set 1 to silence completely (can also send BUZZER OFF/ON over USB)

// ---- Relay (optional) on the RX pin (GPIO3) ----
// 0 = no relay. 1 = relay on RX: USB serial becomes output-only, and you may
// need to unplug the relay's IN wire while uploading.
#define USE_RELAY 0
#define RELAY_ACTIVE_LOW 1 // most cheap relay boards switch ON when IN is LOW
#define RELAY_ON_MS 2500

// ---- Timing ----
#define POLL_MS 150           // how often to ask the server for work
#define AUTH_TIMEOUT_MS 20000 // time allowed for each card / finger step
#define ENROLL_TIMEOUT_MS 30000
