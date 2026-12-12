#pragma once
#include <Arduino.h>
#include <Wire.h>
#include "TerminalArt.h"

// PCF8574 16x2 I2C LCD driver bound explicitly to (sda, scl) so Wire.begin() never
// resets SDA/SCL onto D2/D1 where the R307S sensor is wired.
class LcdI2C {
  static constexpr uint8_t EN = 0x04;
  static constexpr uint8_t RS = 0x01;
  static constexpr uint8_t BACKLIGHT = 0x08;

  uint8_t addr = 0;
  bool ready = false;
  bool hasFrame = false;
  TerminalArt::Frame displayed;

  void writeExpander(uint8_t data) {
    Wire.beginTransmission(addr);
    Wire.write(data | BACKLIGHT);
    Wire.endTransmission();
  }

  void pulseEnable(uint8_t data) {
    writeExpander(data | EN);
    delayMicroseconds(1);
    writeExpander(data & ~EN);
    delayMicroseconds(50);
  }

  void write4(uint8_t nibbleWithMode) {
    writeExpander(nibbleWithMode);
    pulseEnable(nibbleWithMode);
  }

  void send(uint8_t val, uint8_t mode) {
    write4((val & 0xF0) | mode);
    write4(((val << 4) & 0xF0) | mode);
  }

  void cmd(uint8_t c) { send(c, 0); }

public:
  bool begin(uint8_t sdaPin, uint8_t sclPin, uint8_t preferredAddr = 0x27) {
    hasFrame = false;
    Wire.begin(sdaPin, sclPin);
    Wire.setClock(100000);
    addr = 0;
    for (uint8_t a = 1; a < 127; ++a) {
      Wire.beginTransmission(a);
      if (Wire.endTransmission() == 0) {
        Serial.printf("I2C device at 0x%02X\n", a);
        if (a == preferredAddr) addr = a;
        else if (!addr && (a == 0x27 || a == 0x3F || (a >= 0x20 && a <= 0x27) || (a >= 0x38 && a <= 0x3F))) addr = a;
        else if (!addr) addr = a;
      }
    }
    if (!addr) {
      Serial.println(F("LCD NOT FOUND"));
      ready = false;
      return false;
    }

    delay(50);
    writeExpander(0);
    delay(20);
    write4(0x30); delayMicroseconds(4500);
    write4(0x30); delayMicroseconds(4500);
    write4(0x30); delayMicroseconds(150);
    write4(0x20);

    cmd(0x28); // 4-bit, 2-line, 5x8
    cmd(0x0C); // display ON, cursor OFF
    cmd(0x01); // clear
    delay(2);
    cmd(0x06); // entry mode left-to-right

    ready = true;
    Serial.printf("LCD READY at 0x%02X\n", addr);
    return true;
  }

  bool isReady() const { return ready; }

  void createChar(uint8_t slot, const byte charmap[8]) {
    if (!ready) return;
    cmd(0x40 | ((slot & 0x07) << 3));
    for (uint8_t i = 0; i < 8; ++i) send(charmap[i], RS);
    cmd(0x80);
  }

  void showFrame(const TerminalArt::Frame &frame) {
    if (!ready) return;
    for (uint8_t row = 0; row < 2; ++row) {
      bool continuingRun = false;
      for (uint8_t col = 0; col < TerminalArt::COLS; ++col) {
        const uint8_t glyph = frame.cells[row][col];
        if (hasFrame && displayed.cells[row][col] == glyph) {
          continuingRun = false;
          continue;
        }
        if (!continuingRun) cmd((row ? 0xC0 : 0x80) | col);
        send(glyph, RS);
        continuingRun = true;
      }
    }
    displayed = frame;
    hasFrame = true;
  }

  void showLines(const String &a, const String &b, int8_t glyphCol0 = -1) {
    TerminalArt::Frame frame;
    frame.put(0, a.c_str());
    frame.put(1, b.c_str());
    if (glyphCol0 >= 0) frame.cells[0][0] = static_cast<uint8_t>(glyphCol0);
    showFrame(frame);
  }
};
