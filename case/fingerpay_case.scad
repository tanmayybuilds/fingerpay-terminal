// ============================================================
//  FingerPay terminal case: parametric, two parts (base + lid).
//  OpenSCAD: set PART below, then F6 (render) and File > Export STL.
//  Or from the command line:
//    openscad -D 'PART="lid"'  -o lid.stl  fingerpay_case.scad
//    openscad -D 'PART="base"' -o base.stl fingerpay_case.scad
//
//  !! Measure your own modules with a ruler and fix the numbers in the
//  !! "MODULES" section before printing: cheap modules vary by a few mm.
//
//  Lid layout (top view):
//     ┌───────────────────────────────────┐
//     │  ::: buzzer      [  16x2 LCD  ]   │
//     │                                    │
//     │   ┌ TAP CARD ┐      ┌───────┐     │
//     │   │  (RC522  │      │finger │     │
//     │   │  below)  │      │window │     │
//     │   └──────────┘      └───────┘     │
//     └───────────────────────────────────┘
//  The RC522 reads straight through the 1.6 mm floor of the tap zone.
//  Print: PLA, 0.2 mm layers, 20 % infill. Lid upside down, no supports.
// ============================================================

PART = "both";          // "lid", "base" or "both" (preview)

// ---------------- box
W = 170;                // outside width  (X)
D = 120;                // outside depth  (Y)
H_BASE = 42;            // base height (fits NodeMCU on a half breadboard + wiring)
H_LID = 14;             // lid height (room for the LCD backpack and sensor bodies)
WALL = 2.4;
FLOOR = 2.4;
LID_TOP = 2.4;          // lid top thickness (thinner over the card tap zone)
TAP_TOP = 1.6;          // thickness above the RC522 antenna
R = 8;                  // corner radius
LIP = 3;                // overlap lip between base and lid
FIT = 0.3;              // print clearance

// ---------------- MODULES (measure yours!)
// 16x2 LCD with I2C backpack
LCD_PCB = [80, 36];         // circuit board
LCD_BEZEL = [71.5, 25];     // black frame + glass you see (window cut to this)
LCD_HOLES = [75, 31];       // mounting-hole spacing (M3)
LCD_POS = [W/2 + 22, D - 32];   // centre of the LCD on the lid

// RC522 board (antenna side up against the lid)
RC522 = [40, 60];
RC522_POS = [42, 42];

// AS608 optical fingerprint module (rectangular type)
FP_WINDOW = [16, 20];       // opening for the finger (glass area)
FP_BODY = [21.5, 21];       // body under the lid (pocket that holds it)
FP_EARS = 46;               // distance between the two mounting-ear holes (M2.5/M3)
FP_POS = [W - 48, 42];

// buzzer grille
BUZ_POS = [28, D - 28];

// NodeMCU micro-USB cable hole in the back wall of the base
USB_HOLE = [14, 9];
USB_POS_X = 40;             // from the left outer edge
USB_Z = 12;                 // centre height above the base floor

// ================================================================ helpers
module rbox(size, r) {
  hull() for (x = [r, size[0] - r], y = [r, size[1] - r])
    translate([x, y, 0]) cylinder(r = r, h = size[2], $fn = 48);
}
module screw_post(h, od = 7, id = 2.6) {
  difference() { cylinder(d = od, h = h, $fn = 32); translate([0, 0, 1]) cylinder(d = id, h = h, $fn = 24); }
}
CORNERS = [[R + 1, R + 1], [W - R - 1, R + 1], [R + 1, D - R - 1], [W - R - 1, D - R - 1]];

// ================================================================ base
module base() {
  difference() {
    rbox([W, D, H_BASE], R);
    translate([WALL, WALL, FLOOR]) rbox([W - 2*WALL, D - 2*WALL, H_BASE], R - WALL);
    // USB cable hole (back wall)
    translate([USB_POS_X - USB_HOLE[0]/2, D - WALL - 1, FLOOR + USB_Z - USB_HOLE[1]/2])
      cube([USB_HOLE[0], WALL + 2, USB_HOLE[1]]);
    // rubber-feet recesses
    for (c = CORNERS) translate([c[0], c[1], -0.01]) cylinder(d = 10, h = 0.8, $fn = 32);
  }
  // corner screw posts for the lid (M3 self-tapping, 2.6 mm pilot)
  for (c = CORNERS) translate([c[0], c[1], FLOOR]) screw_post(H_BASE - FLOOR);
  // label
  translate([W/2, 6, FLOOR]) linear_extrude(0.6)
    text("FingerPay terminal", size = 5, halign = "center", font = "Liberation Sans:style=Bold");
}

// ================================================================ lid (modelled right way up)
module lid() {
  difference() {
    union() {
      // shell
      difference() {
        rbox([W, D, H_LID], R);
        translate([WALL, WALL, -0.01]) rbox([W - 2*WALL, D - 2*WALL, H_LID - LID_TOP], R - WALL);
      }
      // locating lip that drops inside the base
      translate([WALL + FIT, WALL + FIT, -LIP])
        difference() {
          rbox([W - 2*(WALL + FIT), D - 2*(WALL + FIT), LIP], R - WALL);
          translate([1.6, 1.6, -0.01]) rbox([W - 2*(WALL + FIT) - 3.2, D - 2*(WALL + FIT) - 3.2, LIP + 0.02], R - WALL - 1.6);
        }
      // LCD standoffs
      for (sx = [-1, 1], sy = [-1, 1])
        translate([LCD_POS[0] + sx*LCD_HOLES[0]/2, LCD_POS[1] + sy*LCD_HOLES[1]/2, H_LID - LID_TOP - 4])
          screw_post(4, 6, 2.6);
      // RC522 retaining frame
      translate([RC522_POS[0] - RC522[0]/2 - 1.6, RC522_POS[1] - RC522[1]/2 - 1.6, H_LID - LID_TOP - 5])
        difference() {
          cube([RC522[0] + 3.2, RC522[1] + 3.2, 5]);
          translate([1.6 - FIT/2, 1.6 - FIT/2, -0.01]) cube([RC522[0] + FIT, RC522[1] + FIT, 6]);
          translate([-1, RC522[1]/2 - 6, -0.01]) cube([RC522[0] + 6, 12, 3]);   // wire exit
        }
      // fingerprint pocket walls
      translate([FP_POS[0] - FP_BODY[0]/2 - 1.6, FP_POS[1] - FP_BODY[1]/2 - 1.6, H_LID - LID_TOP - 6])
        difference() {
          cube([FP_BODY[0] + 3.2, FP_BODY[1] + 3.2, 6]);
          translate([1.6 - FIT/2, 1.6 - FIT/2, -0.01]) cube([FP_BODY[0] + FIT, FP_BODY[1] + FIT, 7]);
        }
      // corner columns the lid screws pass through (land on the base posts)
      for (c = CORNERS) translate([c[0], c[1], 0]) cylinder(d = 7, h = H_LID, $fn = 32);
      // fingerprint ear screw posts
      for (sx = [-1, 1]) translate([FP_POS[0] + sx*FP_EARS/2, FP_POS[1], H_LID - LID_TOP - 6]) screw_post(6, 6, 2.4);
    }
    // LCD window
    translate([LCD_POS[0] - LCD_BEZEL[0]/2, LCD_POS[1] - LCD_BEZEL[1]/2, H_LID - LID_TOP - 1]) cube([LCD_BEZEL[0], LCD_BEZEL[1], LID_TOP + 2]);
    // thin floor over the RC522 antenna
    translate([RC522_POS[0] - RC522[0]/2, RC522_POS[1] - RC522[1]/2, H_LID - LID_TOP - 0.01])
      cube([RC522[0], RC522[1], LID_TOP - TAP_TOP]);
    // fingerprint window (chamfered so the finger finds the glass)
    translate([FP_POS[0], FP_POS[1], H_LID - LID_TOP - 0.5])
      hull() {
        translate([-FP_WINDOW[0]/2, -FP_WINDOW[1]/2, 0]) cube([FP_WINDOW[0], FP_WINDOW[1], 0.6]);
        translate([-FP_WINDOW[0]/2 - 1.5, -FP_WINDOW[1]/2 - 1.5, LID_TOP + 0.49]) cube([FP_WINDOW[0] + 3, FP_WINDOW[1] + 3, 0.02]);
      }
    // buzzer grille
    for (i = [-2:2], j = [-2:2]) if (i*i + j*j <= 5)
      translate([BUZ_POS[0] + i*3.4, BUZ_POS[1] + j*3.4, H_LID - LID_TOP - 1]) cylinder(d = 1.8, h = LID_TOP + 2, $fn = 16);
    // corner screw holes (countersunk)
    for (c = CORNERS) translate([c[0], c[1], -LIP - 1]) {
      cylinder(d = 3.4, h = H_LID + LIP + 2, $fn = 24);
      translate([0, 0, LIP + 1 + H_LID - 1.8]) cylinder(d1 = 3.4, d2 = 6.4, h = 1.81, $fn = 24);
    }
    // engraved labels (0.6 mm deep)
    translate([RC522_POS[0], RC522_POS[1] + RC522[1]/2 + 6, H_LID - 0.6]) linear_extrude(1)
      text("TAP CARD", size = 5, halign = "center", valign = "center", font = "Liberation Sans:style=Bold");
    translate([FP_POS[0], FP_POS[1] + FP_BODY[1]/2 + 9, H_LID - 0.6]) linear_extrude(1)
      text("FINGER", size = 5, halign = "center", valign = "center", font = "Liberation Sans:style=Bold");
    translate([W - 14, 10, H_LID - 0.6]) linear_extrude(1)
      text("FingerPay", size = 7, halign = "right", font = "Liberation Sans:style=Bold");
    // card outline in the tap zone
    translate([RC522_POS[0], RC522_POS[1], H_LID - 0.6]) linear_extrude(1)
      difference() { offset(r = 3) square([30, 46], center = true); offset(r = 2.2) square([30, 46], center = true); }
  }
}

// ================================================================ output
if (PART == "base") base();
else if (PART == "lid") translate([0, D, H_LID]) rotate([180, 0, 0]) lid();   // upside down for printing
else { base(); translate([0, 0, H_BASE + LIP + 25]) lid(); }
