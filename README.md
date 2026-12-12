# FingerPay

A payment terminal I built from an ESP8266, a card reader and a fingerprint sensor. Pay with a card, a fingerprint, or both. Server, phone app and firmware included.

<p align="center"><img src="docs/images/demo.gif" width="960" alt="A shop asks for 25 rupees, the customer uses a card and then a fingerprint, and the payment goes through"></p>

*The demo above uses the built-in terminal simulator. Left: the shop. Middle: the terminal. Right: the customer's wallet.*

**Demo money only.** This is a learning project, not a real payment system.

## Try it in two minutes (no hardware)

You need [Node.js](https://nodejs.org) 22.13 or newer.

```bash
git clone https://github.com/tanmayybuilds/fingerpay-terminal
cd fingerpay-terminal/server
npm install
npm run demo
```

It prints three pages to open: the terminal simulator, the shop and the customer. Ask for a payment as the shop, then use Aarav's card and finger on the terminal. Try Aarav's card with Meera's finger too: the payment is declined.

## What it does

- **Each customer picks their own security:** card only, fingerprint only, or card + fingerprint.
- **Both checks must match the same person.** They work in either order, and no money moves after only one.
- **The shop types an amount on a phone.** The terminal shows it and asks the customer to pay.
- **Both sides see the result live,** with optional phone notifications.
- **An admin page** creates accounts, adds demo money, and links cards and fingers.
- **Fingerprints stay inside the sensor.** The server only stores a slot number.

## The terminal

| Outside | Inside |
|---|---|
| <img src="docs/images/front.jpg" alt="The FingerPay prototype: a cardboard box with a fingerprint sensor, card reader and LCD"> | <img src="docs/images/inside.jpg" alt="Inside the box: an ESP8266 on a breadboard wired to the sensors"> |

Yes, it's a cardboard box. The sensors, screen, buzzer and Wi-Fi connection were tested together in it. The automatic tests and the demo above cover full payments with a simulated terminal. There is also a [3D-printable case design](case/).

Parts: ESP8266 NodeMCU, R307S fingerprint sensor, RC522 card reader, 16x2 I2C LCD and a buzzer. Wiring and upload steps are in [docs/HARDWARE.md](docs/HARDWARE.md).

## Run it with your own terminal

```bash
cd server
npm install
npm start
```

The first start prints your admin PIN and the server's address. Open `/admin.html`, create a shop and a customer, then follow [docs/HARDWARE.md](docs/HARDWARE.md) to set up the box.

## How it works

```mermaid
sequenceDiagram
    participant S as Shop phone
    participant V as Server
    participant T as Terminal
    S->>V: Ask for Rs 25
    T->>V: Any work for me?
    V->>T: Take Rs 25
    T->>V: Card A1:B2:C3:D4
    V->>T: Now the finger
    T->>V: Finger slot 1
    V->>V: Same person? Enough balance?
    V->>T: Paid
    V->>S: Paid by Aarav
```

The server is plain Node.js with its built-in SQLite. The only dependency is `web-push`, for notifications.

## Tests

```bash
cd server
npm test
```

The tests start the real server with a temporary database. They cover all three payment modes, both orders, the wrong person's card or finger, low balance, cancelling, paying twice and PIN lockout.

## Not safe for real money

- A card's ID can be copied, so it isn't proof of who is holding it.
- The fingerprint sensor has no check for fake fingers.
- On local Wi-Fi the terminal talks to the server over plain HTTP.
- Nobody independent has reviewed the security.

## Licence

MIT. See [LICENSE](LICENSE).
