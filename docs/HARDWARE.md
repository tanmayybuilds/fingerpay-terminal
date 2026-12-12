# Build the terminal

## Parts

| Part | Job |
|---|---|
| ESP8266 NodeMCU V3 | Runs the terminal, talks to the server over Wi-Fi |
| R307S fingerprint sensor | Stores and matches fingerprints |
| RC522 card reader | Reads 13.56 MHz cards and key fobs |
| 16x2 LCD with I2C backpack | Shows the amount and the result |
| Active-LOW buzzer module | Beeps |

You also need a breadboard, jumper wires and a USB data cable.

## Wiring

Unplug USB before you change any wire.

| Module | Connections |
|---|---|
| **R307S** | 1 (red) to VU (5V), 2 to GND, 3 (TX) to D2, 4 (RX) to D1. Leave 5 and 6 unconnected |
| **RC522** | 3.3V and RST to 3V3, GND to G, SS/SDA to D8, SCK to D5, MOSI to D7, MISO to D6. Leave IRQ unconnected |
| **LCD** | VCC to VU (5V), GND to G, SDA to D3, SCL to D4 |
| **Buzzer** | + to 3V3, - to G, signal to D0 |

- **The RC522 is a 3.3V part.** 5V can damage it.
- Wire colours differ between sensors. Go by the pin numbers.
- On the board used here, the fingerprint sensor only worked from VU, not VIN.

## Upload the firmware

1. In the Arduino IDE, install the **esp8266** board package (3.1.2 was used here).
2. Install these libraries: **MFRC522**, **Adafruit Fingerprint Sensor Library** and **ArduinoJson**.
3. In `firmware/fingerpay_terminal/`, copy `config.example.h` to `config.h`.
4. Edit `config.h`:
   - your Wi-Fi name and password (2.4 GHz only)
   - `SERVER_URL`: the address the server prints when it starts
   - `TERMINAL_KEY`: from the Admin page, under **Advanced connection settings**
   - `FINGERPRINT_BAUD`: the sensor used here is set to 9600. Many are sold set to 57600
5. Choose the board **NodeMCU 1.0 (ESP-12E Module)** and upload.

`config.h` is ignored by Git, so your password stays on your computer.

When it's ready, the LCD shows `FingerPay` and your shop's name.

## Add a card and a finger

On the Admin page, click **Link card** or **Enrol finger** next to a customer and follow the LCD. The same finger is scanned twice.

Use one server with one terminal. When idle, the terminal deletes fingerprints that the server doesn't know about.

## If something doesn't work

- **The LCD lights up but is blank:** turn the contrast knob on the back. If it stays blank, try `0x3F` for `LCD_I2C_ADDR`.
- **The terminal can't find the server:** put both on the same Wi-Fi, and check that your firewall allows TCP port 3000 and UDP port 41234.
- **Fingerprint not found:** check that TX and RX aren't swapped, then try the other baud rate.
- **See what it's doing:** open the Serial Monitor at 115200 baud.

## Case

`case/` has a 3D-printable base and lid, and the OpenSCAD source. Cheap modules differ by a few millimetres, so measure yours and change the numbers at the top of `fingerpay_case.scad` before printing. A box with three cut-outs works too.
