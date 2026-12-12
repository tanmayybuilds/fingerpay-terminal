#pragma once
#include <stdint.h>
#include <string.h>

namespace TerminalArt {
constexpr uint8_t COLS = 16;
enum Glyph : uint8_t { Check, Cross, Card, Finger, Spark, Low, Mid, High };

// HD44780 CGRAM has eight slots. Keep one palette loaded so a scene can change
// without rewriting glyphs while the sensor is sending an answer.
constexpr uint8_t GLYPHS[8][8] = {
  {0, 1, 3, 0b10110, 0b11100, 0b01000, 0, 0},
  {0, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0, 0},
  {0, 0b11111, 0b10001, 0b11111, 0b10001, 0b11111, 0, 0},
  {0b01110, 0b10001, 0b10101, 0b10101, 0b10101, 0b10101, 0b01010, 0},
  {0, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0, 0},
  {0, 0, 0, 0, 0, 0b01110, 0b11111, 0},
  {0, 0, 0, 0b01110, 0b11111, 0b11111, 0b11111, 0},
  {0, 0b01110, 0b11111, 0b11111, 0b11111, 0b11111, 0b11111, 0},
};

struct Frame {
  uint8_t cells[2][COLS];

  Frame() { memset(cells, ' ', sizeof(cells)); }

  void put(uint8_t row, const char *text, uint8_t col = 0, uint8_t end = COLS) {
    while (col < end && *text) {
      const uint8_t value = static_cast<uint8_t>(*text++);
      cells[row][col++] = value >= 32 && value <= 126 ? value : '?';
    }
  }

  void center(uint8_t row, const char *text, uint8_t begin = 0, uint8_t end = COLS) {
    const size_t len = strlen(text);
    const size_t span = end - begin;
    put(row, text, begin + (len < span ? (span - len) / 2 : 0), end);
  }
};

enum class Prompt : uint8_t { Both, Card, Finger, Lift, Hold, Scan, CheckCard, CheckFinger };

inline void orbit(Frame &frame, uint32_t phase, uint8_t row) {
  const uint8_t offset = phase % 3;
  frame.cells[row][offset] = Spark;
  frame.cells[row][COLS - 1 - offset] = Spark;
  frame.cells[row][(offset + 2) % 3] = '.';
  frame.cells[row][COLS - 1 - (offset + 2) % 3] = '.';
}

inline Frame idle(const char *venue, uint32_t phase) {
  Frame frame;
  frame.center(0, "FingerPay", 3, 13);
  orbit(frame, phase, 0);
  frame.center(1, *venue ? venue : "Ready to pay");
  return frame;
}

inline Frame payment(const char *amount, Prompt prompt, bool secondFactor, uint32_t phase) {
  Frame frame;
  const char *instruction = "Tap or scan";
  uint8_t icon = (phase / 2) % 2 ? Card : Finger;
  bool sweep = false;
  switch (prompt) {
    case Prompt::Both: break;
    case Prompt::Card: instruction = "Tap card"; icon = Card; break;
    case Prompt::Finger: instruction = "Place finger"; icon = Finger; break;
    case Prompt::Lift: instruction = "Lift finger"; icon = Finger; break;
    case Prompt::Hold: instruction = "Hold steady"; icon = Finger; break;
    case Prompt::Scan: instruction = "Scanning"; icon = Finger; sweep = true; break;
    case Prompt::CheckCard: instruction = "Checking"; icon = Card; sweep = true; break;
    case Prompt::CheckFinger: instruction = "Checking"; icon = Finger; sweep = true; break;
  }
  frame.cells[0][0] = icon;
  frame.put(0, "Rs ", 1);
  frame.put(0, amount, 4, secondFactor ? 12 : COLS);
  if (secondFactor) frame.put(0, "1/2", 13);
  static constexpr uint8_t PULSE[] = {Low, Mid, High, Mid};
  if (sweep) {
    frame.center(1, instruction);
    const uint8_t lead = phase % 4;
    const uint8_t tail = (lead + 3) % 4;
    frame.cells[1][lead] = High;
    frame.cells[1][15 - lead] = High;
    frame.cells[1][tail] = Low;
    frame.cells[1][15 - tail] = Low;
    return frame;
  }
  frame.center(1, instruction, 0, 15);
  frame.cells[1][15] = PULSE[phase % 4];

  // Keep the text and amount fixed so they remain readable at each frame.
  const size_t len = strlen(instruction);
  if (len <= 13) {
    frame.cells[1][0] = PULSE[(phase + 2) % 4];
  }
  return frame;
}

inline Frame outcome(bool paid, const char *title, const char *detail, uint32_t phase) {
  Frame frame;
  frame.cells[0][0] = paid ? Check : Cross;
  frame.center(0, title, 1, paid ? 13 : COLS);
  if (paid) {
    const uint8_t offset = phase % 3;
    frame.cells[0][13 + offset] = Spark;
    frame.cells[0][13 + (offset + 2) % 3] = '.';
  }
  frame.center(1, detail);
  return frame;
}
} // namespace TerminalArt
