#pragma once
#include <Arduino.h>

// Buffer a complete ACK and validate its checksum before the Adafruit parser sees it.
class CheckedReplies : public Stream {
  Stream &serial;
  uint8_t data[80];
  uint8_t received = 0, expected = 0, size = 0, position = 0;
public:
  unsigned long valid = 0, badChecksum = 0, badHeader = 0;
  explicit CheckedReplies(Stream &source) : serial(source) {}
  void prepare() {
    received = expected = size = position = 0;
    while (serial.available()) serial.read();
  }
  size_t write(uint8_t value) override { return serial.write(value); }
  using Print::write;
  int available() override {
    if (position < size) return size - position;
    size = position = 0;
    while (serial.available()) {
      int value = serial.read();
      if (value < 0) break;
      uint8_t b = value;
      if (received == 0 && b != 0xEF) continue;
      if (received == 1 && b != 1) {
        received = b == 0xEF ? 1 : 0;
        ++badHeader; continue;
      }
      data[received++] = b;
      if (received == 9) {
        uint16_t length = (uint16_t(data[7]) << 8) | data[8];
        if (data[6] != 7 || length < 3 || length > sizeof(data) - 9) {
          received = expected = 0; ++badHeader; continue;
        }
        expected = 9 + length;
      }
      if (expected && received == expected) {
        uint16_t sum = 0;
        for (uint8_t i = 6; i < expected - 2; ++i) sum += data[i];
        uint16_t actual = (uint16_t(data[expected - 2]) << 8) | data[expected - 1];
        uint8_t complete = expected;
        received = expected = 0;
        if (sum != actual) { ++badChecksum; continue; }
        size = complete; ++valid; return size;
      }
    }
    return 0;
  }
  int peek() override { return available() ? data[position] : -1; }
  int read() override { return available() ? data[position++] : -1; }
};
