// 2C02 PPU - JavaScript port of PPU.java from the Java NES emulator.
// Dot-stepped: every call to step() is one PPU dot (three per CPU cycle).
(function (global) {
"use strict";
const NES = global.NES || (global.NES = {});

// Eight 64-color tables, one per PPUMASK emphasis set (row = (ppumask>>5)&7), as 0xRRGGBB.
const EMPHASIS_PALETTE_RGB = [
  [0x575757, 0x000C8E, 0x0800A6, 0x340096, 0x550061, 0x630015, 0x5A0000, 0x3C0E00, 0x112800, 0x003B00, 0x004200, 0x003A05, 0x002652, 0x000000, 0x000000, 0x000000, 0xA5A5A5, 0x0041D9, 0x2F1EFF, 0x6704F2, 0x9400B4, 0xAA0057, 0xA31800, 0x803900, 0x4B5B00, 0x137600, 0x008100, 0x007923, 0x006288, 0x000000, 0x000000, 0x000000, 0xFFFFFF, 0x4A9FFF, 0x797EFF, 0xAF63FF, 0xDD55FF, 0xF757C2, 0xF76A63, 0xDC8810, 0xAEA900, 0x78C400, 0x4AD211, 0x2FCF64, 0x2FBDC4, 0x414141, 0x000000, 0x000000, 0xFFFFFF, 0xB9DDFF, 0xCAD1FF, 0xDEC6FF, 0xF0C0FF, 0xFCC0EE, 0xFDC6CA, 0xF5D0AA, 0xE4DD95, 0xD0E892, 0xBDEEA2, 0xB2EEC0, 0xB0E8E3, 0xB3B3B3, 0x000000, 0x000000],
  [0x593A32, 0x000065, 0x0A007C, 0x33006E, 0x530040, 0x610000, 0x590000, 0x3C0200, 0x131800, 0x002700, 0x002A00, 0x002100, 0x000E31, 0x000000, 0x000000, 0x000000, 0xA67A77, 0x0022A8, 0x3205CB, 0x6700C0, 0x920089, 0xA80035, 0xA10800, 0x7F2700, 0x4C4400, 0x155A00, 0x006000, 0x005707, 0x004061, 0x000000, 0x000000, 0x000000, 0xFDCACE, 0x5175E6, 0x7E58FF, 0xB140FF, 0xDD35E1, 0xF63A93, 0xF44C3A, 0xD96800, 0xAC8600, 0x789D00, 0x4CA800, 0x34A342, 0x36919B, 0x43271E, 0x000000, 0x000000, 0xFDCACE, 0xBBACD5, 0xCBA0E7, 0xDF96E9, 0xF091D9, 0xFB92BC, 0xFB9799, 0xF2A27C, 0xE2AE69, 0xCFB867, 0xBDBD77, 0xB3BC94, 0xB2B7B7, 0xB48785, 0x000000, 0x000000],
  [0x2F5127, 0x000869, 0x00007B, 0x150068, 0x310036, 0x3D0000, 0x360000, 0x1D0C00, 0x002600, 0x003900, 0x004000, 0x003700, 0x002336, 0x000000, 0x000000, 0x000000, 0x709B5F, 0x003AA7, 0x0F19C5, 0x4000B3, 0x670079, 0x7A0024, 0x741600, 0x563600, 0x285800, 0x007200, 0x007C00, 0x007406, 0x005C61, 0x000000, 0x000000, 0x000000, 0xC3EFA9, 0x2394D6, 0x4E74FE, 0x7F5AF9, 0xA94ECA, 0xC0517A, 0xBF6423, 0xA68200, 0x7CA200, 0x4BBC00, 0x20C800, 0x09C533, 0x0AB28C, 0x1C3C16, 0x000000, 0x000000, 0xC3EFA9, 0x83CFB5, 0x93C3C7, 0xA6B9C9, 0xB7B4B9, 0xC1B49C, 0xC2BA7A, 0xBAC55C, 0xAAD14A, 0x97DB48, 0x85E058, 0x7BE075, 0x7ADA97, 0x7DA86B, 0x000000, 0x000000],
  [0x363820, 0x00005B, 0x00006D, 0x1A005D, 0x34002F, 0x400000, 0x390000, 0x200000, 0x001600, 0x002500, 0x002900, 0x002000, 0x000D2C, 0x000000, 0x000000, 0x000000, 0x78785A, 0x002199, 0x1705B6, 0x4600A6, 0x6C006F, 0x7E001D, 0x770800, 0x592500, 0x2C4200, 0x005700, 0x005F00, 0x005501, 0x003F57, 0x000000, 0x000000, 0x000000, 0xC8C6A6, 0x2E72CD, 0x5855F2, 0x883EED, 0xB134BE, 0xC63972, 0xC34B1E, 0xAA6700, 0x808400, 0x509B00, 0x27A500, 0x12A131, 0x158E85, 0x23250F, 0x000000, 0x000000, 0xC8C6A6, 0x8BA8B1, 0x9B9CC2, 0xAD93C3, 0xBE8EB2, 0xC78F96, 0xC79576, 0xBF9F59, 0xAFAB47, 0x9CB447, 0x8BB957, 0x82B973, 0x82B394, 0x858567, 0x000000, 0x000000],
  [0x3F3C6E, 0x000097, 0x0200AE, 0x29009C, 0x450068, 0x4E0020, 0x420000, 0x250000, 0x001100, 0x002200, 0x002900, 0x002417, 0x00145F, 0x000000, 0x000000, 0x000000, 0x7F80BF, 0x002CE7, 0x230DFF, 0x5600FA, 0x7D00BD, 0x8D0063, 0x820304, 0x5F2000, 0x2E3E00, 0x005600, 0x006100, 0x005C3E, 0x00499C, 0x000000, 0x000000, 0x000000, 0xCED4FF, 0x347FFF, 0x6060FF, 0x9247FF, 0xBC3AFF, 0xD23CD1, 0xCE4D76, 0xB2682A, 0x868701, 0x549F04, 0x2BAC35, 0x15AB85, 0x189AE0, 0x2C2856, 0x000000, 0x000000, 0xCED4FF, 0x90B5FF, 0xA0A9FF, 0xB49FFF, 0xC599FF, 0xCF99FF, 0xCF9FE1, 0xC6AAC2, 0xB6B6B0, 0xA3C0AE, 0x92C5BF, 0x88C5DC, 0x87BFFE, 0x8C8ECC, 0x000000, 0x000000],
  [0x3E2E42, 0x00006D, 0x010082, 0x260074, 0x410047, 0x4B0007, 0x410000, 0x240000, 0x000C00, 0x001B00, 0x002000, 0x001900, 0x00083A, 0x000000, 0x000000, 0x000000, 0x806B87, 0x001BB3, 0x2300D3, 0x5400C6, 0x790090, 0x8A003E, 0x800000, 0x5E1A00, 0x2E3600, 0x004B00, 0x005300, 0x004C18, 0x00376E, 0x000000, 0x000000, 0x000000, 0xCEB9D9, 0x3768F4, 0x624CFF, 0x9335FF, 0xBB2AE9, 0xD02D9C, 0xCB3F45, 0xB05A00, 0x857700, 0x548D00, 0x2C980A, 0x189556, 0x1C83AD, 0x2B1C2D, 0x000000, 0x000000, 0xCEB9D9, 0x929BE2, 0xA190F2, 0xB586F3, 0xC581E3, 0xCF82C7, 0xCE88A5, 0xC69289, 0xB69E78, 0xA3A777, 0x92AC87, 0x89ACA3, 0x89A5C6, 0x8C7894, 0x000000, 0x000000],
  [0x2A393D, 0x000070, 0x000082, 0x15006F, 0x30003D, 0x3A0000, 0x310000, 0x170000, 0x001100, 0x002200, 0x002900, 0x002201, 0x001241, 0x000000, 0x000000, 0x000000, 0x667A7D, 0x0027B4, 0x0F09D0, 0x3F00BE, 0x640084, 0x740032, 0x6B0400, 0x4D2000, 0x1F3E00, 0x005500, 0x005F00, 0x00591D, 0x004472, 0x000000, 0x000000, 0x000000, 0xB2CAC9, 0x2077EE, 0x4B59FF, 0x7A41FF, 0xA136DD, 0xB6398F, 0xB34A3B, 0x996600, 0x6F8400, 0x3F9B00, 0x18A705, 0x03A452, 0x0693A7, 0x18262A, 0x000000, 0x000000, 0xB2CAC9, 0x77ACD5, 0x87A0E5, 0x9A97E6, 0xAA92D6, 0xB392B9, 0xB39898, 0xAAA27B, 0x9AAE6A, 0x88B86A, 0x78BC79, 0x6FBC96, 0x6EB6B8, 0x728789, 0x000000, 0x000000],
  [0x2F2F2F, 0x000061, 0x000073, 0x170062, 0x320035, 0x3B0000, 0x320000, 0x190000, 0x000D00, 0x001C00, 0x002000, 0x001900, 0x000833, 0x000000, 0x000000, 0x000000, 0x6C6C6C, 0x001BA2, 0x1400BE, 0x4300AE, 0x670077, 0x760028, 0x6E0000, 0x4F1B00, 0x223700, 0x004C00, 0x005300, 0x004C0E, 0x003762, 0x000000, 0x000000, 0x000000, 0xB8B8B8, 0x2768DB, 0x514CFF, 0x7F35FA, 0xA62ACB, 0xBA2F80, 0xB7412D, 0x9D5B00, 0x737800, 0x448E00, 0x1D9900, 0x099543, 0x0C8397, 0x1D1D1D, 0x000000, 0x000000, 0xB8B8B8, 0x7E9BC3, 0x8E90D4, 0xA086D4, 0xB081C3, 0xB982A7, 0xB98987, 0xB0936A, 0xA09E5A, 0x8EA75A, 0x7EAC6A, 0x75AB86, 0x75A5A7, 0x787878, 0x000000, 0x000000]
];

// Flattened [emphasis * 64 + color] and pre-packed for a little-endian canvas ImageData (0xAABBGGRR).
const PALETTE_ABGR = new Uint32Array(8 * 64);
for (let e = 0; e < 8; e++) {
  for (let i = 0; i < 64; i++) {
    const rgb = EMPHASIS_PALETTE_RGB[e][i];
    PALETTE_ABGR[e * 64 + i] = (0xFF000000 | ((rgb & 0xFF) << 16) | (rgb & 0xFF00) | ((rgb >> 16) & 0xFF)) >>> 0;
  }
}

// Blargg's measured power-on palette RAM (as used by Mesen); fixed so TAS replays are deterministic.
const PALETTE_POWER_ON = [
  0x09, 0x01, 0x00, 0x01, 0x00, 0x02, 0x02, 0x0D, 0x08, 0x10, 0x08, 0x24, 0x00, 0x00, 0x04, 0x2C,
  0x09, 0x01, 0x34, 0x03, 0x00, 0x04, 0x00, 0x14, 0x08, 0x3A, 0x00, 0x02, 0x00, 0x20, 0x2C, 0x08
];

const VIEW_WIDTH = 256, VIEW_HEIGHT = 240;

// $2002 read: VBlank latches when M2 rises, but sprite 0 hit/overflow sample ~2 dots later.
const M2_FALL_LOOKAHEAD_DOTS = 2;
// OAM is DRAM refreshed only by sprite evaluation; with rendering off a byte decays to $00.
// ~20 NTSC frames: test ROMs that pass on hardware leave OAM unrefreshed for several frames.
const OAM_DECAY_DOTS = 1800000;
// A $2007 read asserts Read 5 dots after the CPU issues it.
const PPUDATA_READ_DELAY_DOTS = 5;
// The open bus decays to 0 well under a second.
const PPU_BUS_DECAY_TICKS = 4500000;
// Power-on warm-up: writes to $2000/$2001/$2005/$2006 are ignored for ~29658 CPU cycles.
const PPU_WARMUP_DOTS = 29658 * 3;
// A $2001 write reaches rendering 4 dots later.
const PPUMASK_WRITE_DELAY_DOTS = 4;
// Lag for the second $2006 write: the 3 dots left in the issuing CPU cycle.
const PPUADDR_WRITE_DELAY_DOTS = 3;
const MAX_ROW_SPRITES = 8;
// $2004 is unbuffered and the CPU's read cycle begins 1 dot after `cycle`.
const OAM_READ_LOOKAHEAD_DOTS = 1;
const CONFIRM_M = [1, 2, 0];
// The cartridge sees each A12 level change this many dots after the PPU puts the address on the
// bus (calibrated against blargg's mmc3_test "4-scanline_timing").
const A12_CART_DELAY_DOTS = 2;
const A12_HISTORY_MASK = (1 << A12_CART_DELAY_DOTS) - 1;
// The NMI line's rising edge reaches the CPU's edge detector 2 dots after the $2002 VBlank flag sets.
const VBL_NMI_EDGE_DELAY_DOTS = 2;
const POWER_ON_STATUS = 0xA0;

// What the background fetch pipeline does on each dot of a rendering scanline, looked up by dot
// instead of worked out with range checks every time. Fetches occupy dots 1-256/321-336, the
// shifters run one dot behind (2-257/322-337), reloads land at 9,17,...,257 and 329/337, and
// 337-340 are the two dummy nametable fetches.
const DOT_SHIFT = 1, DOT_LOAD = 2, DOT_FETCH = 4, DOT_DUMMY_ALE = 8, DOT_DUMMY_READ = 16;
const DOT_FLAGS = new Uint8Array(342);
for (let c = 0; c < 342; c++) {
  let f = 0;
  if ((c >= 2 && c <= 257) || (c >= 322 && c <= 337)) f |= DOT_SHIFT;
  if (((c - 1) & 7) === 0 && ((c >= 9 && c <= 257) || c === 329 || c === 337)) f |= DOT_LOAD;
  if ((c >= 1 && c <= 256) || (c >= 321 && c <= 336)) f |= DOT_FETCH;
  else if (c === 337 || c === 339) f |= DOT_DUMMY_ALE;
  else if (c === 338 || c === 340) f |= DOT_DUMMY_READ;
  DOT_FLAGS[c] = f;
}
// "Never": the open-bus decay deadline once the bus has already decayed.
const NO_DEADLINE = Number.MAX_SAFE_INTEGER;

// Every scalar field of the PPU (savestates copy these plus the arrays below).
const DEFAULTS = {
  ppuctrl: 0, ppumask: 0, ppustatus: 0, oamaddr: 0, oamdata: 0, ppuscroll: 0, ppuaddr: 0, ppudata: 0,
  // Loopy registers: v = current VRAM address, t = staging, w = write toggle (addressLatch).
  addressLatch: false, v: 0, t: 0, fineX: 0,
  // a12: level of address line A12 on the PPU bus; a12History: its last dots' levels;
  // a12AtCart: the level last reported to the cartridge.
  a12: false, a12History: 0, a12AtCart: false,
  readBuffer: 0,
  octalLatch: 0, ppuDataReadThisDot: false, ppuDataReadServiced: false,
  ppuDataReadDelay: 0, ppuDataReadBusyDots: 0, ppuDataReadAddr: 0, ppuDataIncPending: false,
  // ppuDataBusDecayAt: the dotClock value at which the open bus has decayed to 0.
  ppuDataBus: 0, ppuDataBusDecayAt: PPU_BUS_DECAY_TICKS,
  cycle: 0, scanline: 0,
  warmupDotsRemaining: 0,
  nmiLine: false, nmiVblLevel: false, suppressVblSet: false, vblankStarted: false,
  oddFrame: false,
  dotClock: 0,
  sprFetchLo: 0, sprFetchHi: 0,
  pendingVblNmiEdge: false, pendingVblNmiDelay: 0, skipDotLatched: false,
  pendingMaskValue: 0, pendingMaskDelay: 0,
  pendingVValue: 0, pendingVDelay: 0,
  evalAddr: 0, evalCopyRemaining: 0, evalSecCount: 0, evalSpritesScanned: 0,
  evalLastReadValue: 0, evalTargetScanline: 0, evalActive: false,
  evalFirstStep: false, evalSpriteZeroInRange: false,
  rowBackdropPaletteIdx: 0,
  bgNextTileId: 0, bgNextAttr: 0, bgNextLsb: 0, bgNextMsb: 0,
  bgShiftPatternLo: 0, bgShiftPatternHi: 0, bgShiftAttrLo: 0, bgShiftAttrHi: 0,
  evalStepsExecuted: 0, evalStartedForScanline: -1,
  evalAddrTotalAdvance: 0, evalSecWriteFrozen: false,
  evalLastStepWasMidCopy: false, evalWasOverflowScanRead: false,
  evalOverflowInitialized: false, evalOverflowN: 0, evalOverflowM: 0,
  evalOverflowState: 0, evalOverflowFreezeStep: 0, evalOverflowNWrapped: false,
  oamCorruptionPending: false, oamCorruptionSeed: 0
};
const FIELDS = Object.keys(DEFAULTS);
// The arrays of the eight sprite units, saved alongside the scalars.
const SPRITE_ARRAYS = ["sprShiftLo", "sprShiftHi", "sprAttrLatch", "sprCounter", "sprHalted", "sprIsZero", "sprPixelOut"];
// Byte memories packed back to back into one savestate buffer: [field, offset, length].
const MEMORY_LAYOUT = [["nametables", 0, 4096], ["paletteRam", 4096, 32], ["oam", 4128, 256], ["secondaryOam", 4384, 32]];
const MEMORY_BYTES = 4416;

class PPU {
  constructor() {
    // Explicit assignments (not Object.assign) so the JS engine keeps this object in fast-property mode.
    this.ppuctrl = 0;
    this.ppumask = 0;
    this.ppustatus = 0;
    this.oamaddr = 0;
    this.oamdata = 0;
    this.ppuscroll = 0;
    this.ppuaddr = 0;
    this.ppudata = 0;
    this.addressLatch = false;
    this.v = 0;
    this.t = 0;
    this.fineX = 0;
    this.a12 = false;
    this.a12History = 0;
    this.a12AtCart = false;
    this.readBuffer = 0;
    this.octalLatch = 0;
    this.ppuDataReadThisDot = false;
    this.ppuDataReadServiced = false;
    this.ppuDataReadDelay = 0;
    this.ppuDataReadBusyDots = 0;
    this.ppuDataReadAddr = 0;
    this.ppuDataIncPending = false;
    this.ppuDataBus = 0;
    this.ppuDataBusDecayAt = 4500000;
    this.cycle = 0;
    this.scanline = 0;
    this.warmupDotsRemaining = 0;
    this.nmiLine = false;
    this.nmiVblLevel = false;
    this.suppressVblSet = false;
    this.vblankStarted = false;
    this.oddFrame = false;
    this.dotClock = 0;
    this.sprFetchLo = 0;
    this.sprFetchHi = 0;
    this.pendingVblNmiEdge = false;
    this.pendingVblNmiDelay = 0;
    this.skipDotLatched = false;
    this.pendingMaskValue = 0;
    this.pendingMaskDelay = 0;
    this.pendingVValue = 0;
    this.pendingVDelay = 0;
    this.evalAddr = 0;
    this.evalCopyRemaining = 0;
    this.evalSecCount = 0;
    this.evalSpritesScanned = 0;
    this.evalLastReadValue = 0;
    this.evalTargetScanline = 0;
    this.evalActive = false;
    this.evalFirstStep = false;
    this.evalSpriteZeroInRange = false;
    this.rowBackdropPaletteIdx = 0;
    this.bgNextTileId = 0;
    this.bgNextAttr = 0;
    this.bgNextLsb = 0;
    this.bgNextMsb = 0;
    this.bgShiftPatternLo = 0;
    this.bgShiftPatternHi = 0;
    this.bgShiftAttrLo = 0;
    this.bgShiftAttrHi = 0;
    this.evalStepsExecuted = 0;
    this.evalStartedForScanline = -1;
    this.evalAddrTotalAdvance = 0;
    this.evalSecWriteFrozen = false;
    this.evalLastStepWasMidCopy = false;
    this.evalWasOverflowScanRead = false;
    this.evalOverflowInitialized = false;
    this.evalOverflowN = 0;
    this.evalOverflowM = 0;
    this.evalOverflowState = 0;
    this.evalOverflowFreezeStep = 0;
    this.evalOverflowNWrapped = false;
    this.oamCorruptionPending = false;
    this.oamCorruptionSeed = 0;
    this.bus = null;
    this.cpu = null;

    // Sized for four-screen (4x1KB); the cartridge decides how many slots are distinct.
    this.nametables = new Uint8Array(4096);
    this.paletteRam = new Uint8Array(32);
    this.oam = new Uint8Array(256);
    this.oamRefreshDot = new Float64Array(256);
    this.secondaryOam = new Uint8Array(32);

    // Eight 2C02 sprite output units (two shifters, attribute latch, X down-counter).
    this.sprShiftLo = new Int32Array(MAX_ROW_SPRITES);
    this.sprShiftHi = new Int32Array(MAX_ROW_SPRITES);
    this.sprAttrLatch = new Int32Array(MAX_ROW_SPRITES);
    this.sprCounter = new Int32Array(MAX_ROW_SPRITES);
    this.sprHalted = new Uint8Array(MAX_ROW_SPRITES);
    this.sprIsZero = new Uint8Array(MAX_ROW_SPRITES);
    this.sprPixelOut = new Int32Array(MAX_ROW_SPRITES);

    // The screen: the PPU writes each pixel here live, dot by dot (0xAABBGGRR per pixel).
    // Scratch for the current dot only: non-zero when some sprite unit output a pixel (set by
    // clockSpriteUnits, read by renderPixel in the same step, so it isn't part of a savestate).
    this.sprAnyOut = 0;

    // Speed-up for the sprite units. A unit whose shifters are empty can't draw anything, so it is
    // "lazy": instead of being clocked every dot it is only owed ticks (sprLazyOwed), which
    // sprFlushLazy() pays off in one go before anything looks at or changes a unit. Only the units
    // listed in sprActive are clocked dot by dot. All of this is derived from the unit arrays, so
    // none of it is part of a savestate.
    // True while any of the rarely-pending per-dot countdowns is running (see runDotEvents), so the
    // common dot pays for one check instead of one per countdown. Derived, not part of a savestate.
    this.dotEvents = true;
    // True while an A12 level change is still travelling to the cartridge (see reportA12ToCartridge).
    this.a12Watch = false;
    // False when the inserted cartridge ignores A12 (everything but MMC3-style boards): the line
    // is then not tracked at all, which nothing can observe. Set by Bus.insertCartridge.
    this.a12Used = true;

    this.sprLazyMask = 0xFF;
    this.sprLazyOwed = 0;
    this.sprActive = new Uint8Array(MAX_ROW_SPRITES);
    this.sprActiveCount = 0;

    this.framebuffer = new Uint32Array(VIEW_WIDTH * VIEW_HEIGHT);
    this.framebuffer.fill(0xFF000000);
  }

  connectBus(bus) { this.bus = bus; }
  connectCPU(cpu) { this.cpu = cpu; }

  // Pays the lazy sprite units the dots they are owed. Each owed dot is what clockSpriteUnits()
  // does to a unit with empty shifters: count down, then halt; it outputs nothing either way.
  sprFlushLazy() {
    const owed = this.sprLazyOwed;
    if (owed === 0) return;
    this.sprLazyOwed = 0;
    const mask = this.sprLazyMask, halted = this.sprHalted, counter = this.sprCounter;
    for (let i = 0; i < MAX_ROW_SPRITES; i++) {
      if ((mask & (1 << i)) === 0 || halted[i] !== 0) continue;
      if (counter[i] >= owed) counter[i] -= owed;
      else { counter[i] = 0; halted[i] = 1; }
    }
  }

  // Rebuilds the list of units that need clocking every dot from sprLazyMask.
  sprRebuildActive() {
    const mask = this.sprLazyMask, active = this.sprActive;
    let count = 0;
    for (let i = 0; i < MAX_ROW_SPRITES; i++) {
      if ((mask & (1 << i)) === 0) active[count++] = i;
    }
    this.sprActiveCount = count;
  }

  // Sorts every unit into lazy / active after the unit arrays were replaced wholesale.
  sprReclassify() {
    let mask = 0;
    for (let i = 0; i < MAX_ROW_SPRITES; i++) {
      if (this.sprShiftLo[i] === 0 && this.sprShiftHi[i] === 0) { mask |= 1 << i; this.sprPixelOut[i] = 0; }
    }
    this.sprLazyMask = mask;
    this.sprLazyOwed = 0;
    this.sprRebuildActive();
  }

  // Re-sorts one unit after fetchSpriteSlot() loaded it.
  sprClassifyUnit(n) {
    const lazy = this.sprShiftLo[n] === 0 && this.sprShiftHi[n] === 0;
    if (lazy) this.sprPixelOut[n] = 0;
    const mask = lazy ? (this.sprLazyMask | (1 << n)) : (this.sprLazyMask & ~(1 << n));
    if (mask !== this.sprLazyMask) {
      this.sprLazyMask = mask;
      this.sprRebuildActive();
    }
  }

  // VBlank/sprite0hit/overflow all clear together on dot 1 of pre-render (scanline 261).
  dotsUntilPreRenderFlagClear() {
    if (this.scanline === 261 && this.cycle === 0) return 1;
    if (this.scanline === 260) return (341 - this.cycle) + 1;
    return 0x7FFFFFFF;
  }

  // Emphasis is sampled live from PPUMASK: a mid-scanline $2001 write re-tints from the next dot.
  currentPaletteRgb(paletteIndex) {
    let idx = paletteIndex & 0x3F;
    // Greyscale (PPUMASK bit 0) forces the low 4 bits to 0 at the DAC.
    if ((this.ppumask & 0x01) !== 0) idx &= 0x30;
    return PALETTE_ABGR[((this.ppumask >> 5) & 0x07) * 64 + idx];
  }

  // ---- OAM with decay ----
  oamDecayed(index) { return this.dotClock - this.oamRefreshDot[index] > OAM_DECAY_DOTS; }

  // All OAM reads go through here; a decayed cell is zeroed in place.
  oamRead(index) {
    index &= 0xFF;
    if (this.oamDecayed(index)) { this.oam[index] = 0; this.oamRefreshDot[index] = this.dotClock; }
    return this.oam[index];
  }

  oamWrite(index, value) {
    index &= 0xFF;
    this.oam[index] = value;
    this.oamRefreshDot[index] = this.dotClock;
  }

  oamRefreshAll() {
    const oam = this.oam, refresh = this.oamRefreshDot, now = this.dotClock;
    for (let i = 0; i < 256; i++) {
      if (now - refresh[i] > OAM_DECAY_DOTS) oam[i] = 0;
      refresh[i] = now;
    }
  }

  // Address line A12 on the PPU bus, which the cartridge watches (MMC3's scanline counter). While
  // rendering the bus carries each fetch's address; otherwise it carries v, so $2006/$2007
  // accesses move it too.
  setBusA12(address) {
    if (!this.a12Used) return;
    const high = (address & 0x1000) !== 0;
    if (high !== this.a12) {
      this.a12 = high;
      this.a12Watch = true;
    }
  }

  // Once per dot, before the dot's own work, while a level change is in transit: the cartridge
  // sees A12 as it was A12_CART_DELAY_DOTS ago.
  reportA12ToCartridge() {
    const a12 = this.a12;
    const history = ((this.a12History << 1) | (a12 ? 1 : 0)) & A12_HISTORY_MASK;
    this.a12History = history;
    const level = (history & (1 << (A12_CART_DELAY_DOTS - 1))) !== 0;
    if (level !== this.a12AtCart) {
      this.a12AtCart = level;
      if (this.bus !== null) this.bus.ppuA12(level);
    }
    // Settled once every remembered dot agrees with the bus: nothing more to report until it moves.
    if (history === (a12 ? A12_HISTORY_MASK : 0)) this.a12Watch = false;
  }

  // True while the fetch logic, not v, is driving the address bus.
  fetchesOwnBus() {
    return (this.ppumask & 0x18) !== 0 && (this.scanline <= 239 || this.scanline === 261);
  }

  // NMI line = AND(VBlank flag, PPUCTRL bit 7), edge-triggered into the CPU.
  updateNmiLine() {
    const newLine = this.nmiVblLevel && ((this.ppuctrl & 0x80) !== 0);
    if (newLine && !this.nmiLine && this.cpu !== null) this.cpu.raiseNMI();
    this.nmiLine = newLine;
  }

  consumeVBlankStart() {
    const result = this.vblankStarted;
    this.vblankStarted = false;
    return result;
  }

  // Reset button: clears PPUCTRL/PPUMASK/w/t/fine X/read buffer, leaves PPUSTATUS/OAMADDR/v/OAM/VRAM/palette
  // alone, then ignores writes for the same ~29658 CPU cycles as power-on.
  reset() {
    this.ppuctrl = 0; this.ppumask = 0;
    this.pendingMaskDelay = 0; this.pendingMaskValue = 0;
    this.ppuscroll = 0; this.ppudata = 0;
    this.addressLatch = false; this.t = 0; this.fineX = 0;
    this.readBuffer = 0;
    this.cycle = 0; this.scanline = 0;
    this.oddFrame = false;
    this.nmiLine = false;
    this.warmupDotsRemaining = PPU_WARMUP_DOTS;
    this.dotEvents = true;
    this.updateNmiLine();
  }

  // Cold boot: PPUSTATUS $A0, OAMADDR/PPUADDR $00, CIRAM $FF, palette RAM at its observed boot contents,
  // OAM fully decayed to $00. Every internal latch goes back to its initial value too, so a replay
  // from power-on always starts from exactly the same machine state.
  // powerOnStatus: PPUSTATUS at power-on. On hardware the VBlank and sprite overflow flags come up
  // in an unpredictable state (sprite 0 hit is always clear); the default gives reproducible boots.
  hardReset(powerOnStatus) {
    if (powerOnStatus === undefined) powerOnStatus = POWER_ON_STATUS;
    Object.assign(this, DEFAULTS);
    this.a12Watch = false;
    this.reset();
    this.ppustatus = powerOnStatus & 0xA0;
    this.oamaddr = 0; this.ppuaddr = 0; this.v = 0;
    this.nametables.fill(0xFF);
    for (let i = 0; i < 32; i++) this.paletteRam[i] = PALETTE_POWER_ON[i];
    this.oam.fill(0);
    this.dotClock = 0;
    this.oamRefreshDot.fill(0);
    this.secondaryOam.fill(0);
    this.sprShiftLo.fill(0); this.sprShiftHi.fill(0); this.sprAttrLatch.fill(0);
    this.sprCounter.fill(0); this.sprHalted.fill(0); this.sprIsZero.fill(0); this.sprPixelOut.fill(0);
    this.sprReclassify();
    this.ppuDataBus = 0;
    this.ppuDataBusDecayAt = PPU_BUS_DECAY_TICKS;
    this.vblankStarted = false;
  }

  // ---- savestates (TAS greenzone) ----
  // The screen itself is not part of a savestate; the TAS Maker redraws it by re-running a frame.
  snapshot() {
    this.sprFlushLazy();
    const n = FIELDS.length;
    const vals = new Array(n + SPRITE_ARRAYS.length * MAX_ROW_SPRITES);
    for (let i = 0; i < n; i++) vals[i] = this[FIELDS[i]];
    let k = n;
    for (let j = 0; j < SPRITE_ARRAYS.length; j++) {
      const a = this[SPRITE_ARRAYS[j]];
      for (let i = 0; i < MAX_ROW_SPRITES; i++) vals[k++] = a[i];
    }
    const mem = new Uint8Array(MEMORY_BYTES);
    for (let j = 0; j < MEMORY_LAYOUT.length; j++) mem.set(this[MEMORY_LAYOUT[j][0]], MEMORY_LAYOUT[j][1]);
    return { vals, mem, oamRefreshDot: this.oamRefreshDot.slice() };
  }

  restore(s) {
    const n = FIELDS.length, vals = s.vals;
    for (let i = 0; i < n; i++) this[FIELDS[i]] = vals[i];
    let k = n;
    for (let j = 0; j < SPRITE_ARRAYS.length; j++) {
      const a = this[SPRITE_ARRAYS[j]];
      for (let i = 0; i < MAX_ROW_SPRITES; i++) a[i] = vals[k++];
    }
    this.sprReclassify();
    this.dotEvents = true;
    this.a12Watch = true;
    // Only meaningful within one dot; a checkpoint is never taken mid-dot.
    this.ppuDataReadThisDot = false;
    this.ppuDataReadServiced = false;
    for (let j = 0; j < MEMORY_LAYOUT.length; j++) {
      const m = MEMORY_LAYOUT[j];
      this[m[0]].set(s.mem.subarray(m[1], m[1] + m[2]));
    }
    this.oamRefreshDot.set(s.oamRefreshDot);
  }

  // Loopy Y increment at dot 256: coarse Y past 29 flips the vertical nametable (bit 11);
  // 30-31 are attribute rows that wrap without flipping.
  incrementY() {
    if ((this.v & 0x7000) !== 0x7000) {
      this.v += 0x1000;
    } else {
      this.v &= ~0x7000;
      let coarseY = (this.v & 0x03E0) >> 5;
      if (coarseY === 29) {
        coarseY = 0;
        this.v ^= 0x0800;
      } else if (coarseY === 31) {
        coarseY = 0;
      } else {
        coarseY++;
      }
      this.v = (this.v & ~0x03E0) | (coarseY << 5);
    }
  }

  // Coarse X increment every 8 fetch dots; past 31 flips the horizontal nametable (bit 10).
  incrementScrollX() {
    if ((this.v & 0x001F) === 31) {
      this.v &= ~0x001F;
      this.v ^= 0x0400;
    } else {
      this.v++;
    }
  }

  // Pattern shifters' serial input is tied high on real hardware.
  updateBgShifters() {
    this.bgShiftPatternLo = (this.bgShiftPatternLo << 1) | 1;
    this.bgShiftPatternHi = (this.bgShiftPatternHi << 1) | 1;
    this.bgShiftAttrLo = (this.bgShiftAttrLo << 1) & 0xFFFF;
    this.bgShiftAttrHi = (this.bgShiftAttrHi << 1) & 0xFFFF;
  }

  // Attribute bits are expanded to all-0/all-1 bytes so the per-dot mux works for palette selection too.
  loadBgShifters() {
    this.bgShiftPatternLo = (this.bgShiftPatternLo & 0xFF00) | this.bgNextLsb;
    this.bgShiftPatternHi = (this.bgShiftPatternHi & 0xFF00) | this.bgNextMsb;
    this.bgShiftAttrLo = (this.bgShiftAttrLo & 0xFF00) | (((this.bgNextAttr & 0x01) !== 0) ? 0xFF : 0x00);
    this.bgShiftAttrHi = (this.bgShiftAttrHi & 0xFF00) | (((this.bgNextAttr & 0x02) !== 0) ? 0xFF : 0x00);
  }

  // Each fetch is two dots: the ALE dot latches the low 8 address bits in an external octal latch,
  // the read dot re-drives only the upper 6 bits.
  fetchAleAddr(phase) {
    const v = this.v;
    switch (phase) {
      case 0: return 0x2000 | (v & 0x0FFF);
      case 1: return 0x23C0 | (v & 0x0C00) | ((v >> 4) & 0x38) | ((v >> 2) & 0x07);
      default: {
        const bgTableOffset = ((this.ppuctrl & 0x10) !== 0) ? 0x1000 : 0x0000;
        const fineY = (v >> 12) & 0x07;
        return bgTableOffset + (this.bgNextTileId * 16) + fineY + (phase === 3 ? 8 : 0);
      }
    }
  }

  // ALE dot: if a $2007 Read lands on the same dot, the latch keeps its stale low byte.
  aleDot(phase) {
    const addr = this.fetchAleAddr(phase);
    this.setBusA12(addr);
    if (this.ppuDataReadThisDot) {
      this.readBuffer = this.ppuRead((addr & 0x3F00) | this.octalLatch);
      this.ppuDataReadServiced = true;
      return;
    }
    this.octalLatch = addr & 0xFF;
  }

  readDot(phase) {
    const addr = (this.fetchAleAddr(phase) & 0x3F00) | this.octalLatch;
    this.setBusA12(addr);
    const data = this.ppuRead(addr);
    // Address/data share pins, so the latch tracks the data byte until the next ALE.
    this.octalLatch = data;
    // A $2007 read landing on a read dot takes whatever the fetch read.
    if (this.ppuDataReadThisDot) {
      this.readBuffer = data;
      this.ppuDataReadServiced = true;
    }
    return data;
  }

  // Sprite-fetch counterpart to aleDot/readDot (dots 257-320).
  spriteAleDot(addr) {
    this.setBusA12(addr);
    if (this.ppuDataReadThisDot) {
      this.readBuffer = this.ppuRead((addr & 0x3F00) | this.octalLatch);
      this.ppuDataReadServiced = true;
      return;
    }
    this.octalLatch = addr & 0xFF;
  }

  spriteReadDot(addr) {
    const a = (addr & 0x3F00) | this.octalLatch;
    this.setBusA12(a);
    const data = this.ppuRead(a);
    this.octalLatch = data;
    if (this.ppuDataReadThisDot) {
      this.readBuffer = data;
      this.ppuDataReadServiced = true;
    }
    return data;
  }

  // Pattern-table address for a sprite slot's fetch dots; an unused ($FF) slot still drives a real address.
  spritePatternFetchAddr(slot, highPlane) {
    const base = slot * 4;
    const y = this.secondaryOam[base];
    const tileIndex = this.secondaryOam[base + 1];
    const attr = this.secondaryOam[base + 2];
    const tall = (this.ppuctrl & 0x20) !== 0;
    const spriteHeight = tall ? 16 : 8;
    const spritePatternBase = ((this.ppuctrl & 0x08) !== 0) ? 0x1000 : 0x0000;
    const flipV = (attr & 0x80) !== 0;
    const patternTableOffset = tall ? (((tileIndex & 0x01) !== 0) ? 0x1000 : 0x0000) : spritePatternBase;
    const tileNumber = tall ? (tileIndex & 0xFE) : tileIndex;
    let row = (this.scanline & 0xFF) - y;
    if (row < 0 || row >= spriteHeight) row = flipV ? 0 : spriteHeight - 1;
    const rowInTile = flipV ? (spriteHeight - 1 - row) : row;
    let tileOffset;
    if (tall) {
      const half = rowInTile >> 3;
      const rowWithinHalf = rowInTile & 7;
      tileOffset = patternTableOffset + ((tileNumber + half) * 16) + rowWithinHalf;
    } else {
      tileOffset = patternTableOffset + (tileNumber * 16) + rowInTile;
    }
    return tileOffset + (highPlane ? 8 : 0);
  }

  // ALE/Read cadence for the sprite-fetch window (dots 257-320).
  spriteFetchAleStep(cycle) {
    const slot = (cycle - 257) >> 3;
    switch ((cycle - 257) & 7) {
      case 0: this.spriteAleDot(this.fetchAleAddr(0)); break;
      case 1: this.spriteReadDot(this.fetchAleAddr(0)); break;
      case 2: this.spriteAleDot(this.fetchAleAddr(0)); break;
      case 3: this.spriteReadDot(this.fetchAleAddr(0)); break;
      case 4: this.spriteAleDot(this.spritePatternFetchAddr(slot, false)); break;
      case 5: this.sprFetchLo = this.spriteReadDot(this.spritePatternFetchAddr(slot, false)); break;
      case 6: this.spriteAleDot(this.spritePatternFetchAddr(slot, true)); break;
      case 7: this.sprFetchHi = this.spriteReadDot(this.spritePatternFetchAddr(slot, true)); break;
    }
  }

  // Fetches occupy dots 1-256/321-336, shifters run one dot behind (2-257/322-337), reloads
  // land at 9,17,...,257 and 329/337.
  // flags: this dot's DOT_FLAGS entry (never 0 here).
  bgFetchAndShiftStep(cycle, flags) {
    if ((flags & DOT_SHIFT) !== 0) {
      this.bgShiftPatternLo = (this.bgShiftPatternLo << 1) | 1;
      this.bgShiftPatternHi = (this.bgShiftPatternHi << 1) | 1;
      this.bgShiftAttrLo = (this.bgShiftAttrLo << 1) & 0xFFFF;
      this.bgShiftAttrHi = (this.bgShiftAttrHi << 1) & 0xFFFF;
    }
    if ((flags & DOT_LOAD) !== 0) this.loadBgShifters();
    if ((flags & DOT_FETCH) !== 0) {
      switch ((cycle - 1) & 7) {
        case 0:
          this.aleDot(0);
          break;
        case 1:
          this.bgNextTileId = this.readDot(0);
          break;
        case 2:
          this.aleDot(1);
          break;
        case 3: {
          let attr = this.readDot(1);
          if ((this.v & 0x0040) !== 0) attr >>= 4;
          if ((this.v & 0x0002) !== 0) attr >>= 2;
          this.bgNextAttr = attr & 0x03;
          break;
        }
        case 4:
          this.aleDot(2);
          break;
        case 5:
          this.bgNextLsb = this.readDot(2);
          break;
        case 6:
          this.aleDot(3);
          break;
        case 7:
          this.bgNextMsb = this.readDot(3);
          this.incrementScrollX();
          break;
      }
    } else if ((flags & DOT_DUMMY_ALE) !== 0) {
      // Dummy nametable fetches at scanline end still drive ALE and the octal latch.
      this.aleDot(0);
    } else if ((flags & DOT_DUMMY_READ) !== 0) {
      this.bgNextTileId = this.readDot(0);
    }
  }

  // $2007 auto-increment: +1/+32 with rendering off, but during a rendering visible/pre-render
  // line it runs the renderer's coarse-X and Y increments instead.
  incrementVramAddressAfterCpuAccess() {
    const renderingEnabled = (this.ppumask & 0x18) !== 0;
    const visibleOrPrerender = this.scanline <= 239 || this.scanline === 261;
    if (renderingEnabled && visibleOrPrerender) {
      this.incrementScrollX();
      this.incrementY();
    } else {
      this.v += ((this.ppuctrl & 0x04) !== 0) ? 32 : 1;
    }
    // v is 15-bit.
    this.v &= 0x7FFF;
  }

  // ---- CPU-facing registers ($2000-$2007) ----
  cpuRead(address) {
    // The open bus decays to 0 a fixed time after it was last driven. Only these reads can see
    // it, so the deadline is checked here instead of counting down every dot.
    if (this.dotClock >= this.ppuDataBusDecayAt) {
      this.ppuDataBus = 0;
      this.ppuDataBusDecayAt = NO_DEADLINE;
    }
    switch (address) {
      case 0x2002: { // PPUSTATUS - bits 5-7 real, rest open bus
        // Bits 6/5 sample ~2 dots after bit 7, so a read straddling the pre-render clear
        // sees VBlank set but the sprite flags gone.
        let statusBits = this.ppustatus & 0xE0;
        if (this.dotsUntilPreRenderFlagClear() <= M2_FALL_LOOKAHEAD_DOTS) statusBits &= ~0x60;
        const status = (statusBits | (this.ppuDataBus & 0x1F)) & 0xFF;
        this.ppustatus &= ~0x80;
        this.nmiVblLevel = false;
        if (this.scanline === 241 && this.cycle === 0) this.suppressVblSet = true;
        // Read races the flag-set tick: the flag stands, but NMI is suppressed.
        if (this.scanline === 241 && this.cycle === 1 && this.cpu !== null) this.cpu.cancelPendingNMI();
        this.updateNmiLine(); // a read-cleared VBlank flag can also drop the NMI line
        this.addressLatch = false;
        // Only bits 5-7 are driven, so the open-bus decay clock isn't reset.
        this.ppuDataBus = status;
        return status;
      }

      case 0x2004: { // OAMDATA
        const oamVal = this.oamBusValueAtCycle(OAM_READ_LOOKAHEAD_DOTS);
        this.ppuDataBus = oamVal;
        this.ppuDataBusDecayAt = this.dotClock + PPU_BUS_DECAY_TICKS;
        return this.ppuDataBus & 0xFF;
      }

      case 0x2007: { // PPUDATA
        // A second read one CPU cycle after another finds the read state machine still busy and
        // is ignored; the CPU sees the bus's last value.
        if (this.ppuDataReadBusyDots > 0) return this.ppuDataBus & 0xFF;
        this.ppuDataReadBusyDots = 4;
        this.dotEvents = true;
        this.flushPendingV();
        if (!this.fetchesOwnBus()) this.setBusA12(this.v);
        let data = this.readBuffer;
        // For palette addresses the buffer still loads the underlying nametable byte ($1000 lower).
        const delayedBuffer = (this.ppumask & 0x18) !== 0 && (this.scanline <= 239 || this.scanline === 261);
        if (delayedBuffer) {
          this.ppuDataReadAddr = this.v;
          this.ppuDataReadDelay = PPUDATA_READ_DELAY_DOTS;
          this.dotEvents = true;
        } else {
          this.readBuffer = ((this.v & 0x3FFF) >= 0x3F00) ? this.peekNametable((this.v - 0x1000) & 0x2FFF) : this.ppuRead(this.v);
        }

        // v carries a 15th bit (fine Y's top bit) that the address bus doesn't, so decode on 14
        // bits: $3FFF steps to $0000, not into the palette.
        if ((this.v & 0x3FFF) >= 0x3F00) {
          // Palette reads are unbuffered with open-bus upper 2 bits; greyscale masks the read path only.
          let pal = this.ppuRead(this.v) & 0x3F;
          if ((this.ppumask & 0x01) !== 0) pal &= 0x30;
          data = pal | (this.ppuDataBus & 0xC0);
        }

        // The increment is delayed with the buffer fill so fetch dots in between still see the old v.
        if (delayedBuffer) {
          this.ppuDataIncPending = true;
        } else {
          this.incrementVramAddressAfterCpuAccess();
        }
        if (!this.fetchesOwnBus()) this.setBusA12(this.v); // the increment itself can pulse A12
        this.ppuDataBus = data & 0xFF;
        this.ppuDataBusDecayAt = this.dotClock + PPU_BUS_DECAY_TICKS;
        return data & 0xFF;
      }

      default: // write-only registers read open bus
        return this.ppuDataBus & 0xFF;
    }
  }

  cpuWrite(address, data) {
    const val = data & 0xFF;
    this.ppuDataBus = val;
    this.ppuDataBusDecayAt = this.dotClock + PPU_BUS_DECAY_TICKS;
    switch (address) {
      case 0x2000: // PPUCTRL
        if (this.warmupDotsRemaining > 0) break;
        this.ppuctrl = val;
        this.t = (this.t & 0xF3FF) | ((val & 0x03) << 10);
        this.updateNmiLine(); // toggling bit 7 can raise the NMI line immediately
        break;
      case 0x2001: // PPUMASK - applied after PPUMASK_WRITE_DELAY_DOTS
        if (this.warmupDotsRemaining > 0) break;
        this.pendingMaskValue = val;
        this.pendingMaskDelay = PPUMASK_WRITE_DELAY_DOTS;
        this.dotEvents = true;
        break;
      case 0x2003: // OAMADDR
        this.oamaddr = val;
        break;
      case 0x2004: { // OAMDATA
        const renderingEnabled = (this.ppumask & 0x18) !== 0;
        const visibleOrPrerender = this.scanline <= 239 || this.scanline === 261;
        if (renderingEnabled && visibleOrPrerender) {
          // While rendering a $2004 write never reaches OAM; it only bumps OAMADDR by 4 and realigns.
          this.oamaddr = ((this.oamaddr + 4) & 0xFF) & 0xFC;
        } else {
          this.oamWrite(this.oamaddr, val);
          this.oamaddr = (this.oamaddr + 1) & 0xFF;
        }
        break;
      }
      case 0x2005: // PPUSCROLL
        if (this.warmupDotsRemaining > 0) break;
        if (!this.addressLatch) {
          this.t = (this.t & 0xFFE0) | ((val >> 3) & 0x1F);
          this.fineX = val & 0x07;
          this.addressLatch = true;
        } else {
          this.t = (this.t & 0x8FFF) | ((val & 0x07) << 12);
          this.t = (this.t & 0xFC1F) | ((val & 0xF8) << 2);
          this.addressLatch = false;
        }
        break;
      case 0x2006: // PPUADDR
        if (this.warmupDotsRemaining > 0) break;
        this.flushPendingV();
        if (!this.addressLatch) {
          this.t = (this.t & 0x00FF) | ((val & 0x3F) << 8);
          this.addressLatch = true;
        } else {
          this.t = (this.t & 0x7F00) | val;
          // The t->v copy lands a few dots late, so a fetch can straddle it.
          if ((this.ppumask & 0x18) !== 0 && (this.scanline <= 239 || this.scanline === 261)) {
            this.pendingVValue = this.t;
            this.pendingVDelay = PPUADDR_WRITE_DELAY_DOTS;
            this.dotEvents = true;
          } else {
            this.v = this.t;
            this.setBusA12(this.v);
          }
          this.addressLatch = false;
        }
        break;
      case 0x2007: // PPUDATA
        this.flushPendingV();
        if (!this.fetchesOwnBus()) this.setBusA12(this.v);
        this.ppuWrite(this.v, val);
        this.incrementVramAddressAfterCpuAccess();
        if (!this.fetchesOwnBus()) this.setBusA12(this.v); // the increment itself can pulse A12
        break;
    }
  }

  // Side-effect-free register peek for the memory viewer.
  debugRead(address) {
    switch (address & 0x0007) {
      case 0: return this.ppuctrl;
      case 1: return this.ppumask;
      case 2: return this.ppustatus;
      case 3: return this.oamaddr;
      case 4: return this.oamDecayed(this.oamaddr & 0xFF) ? 0 : this.oam[this.oamaddr & 0xFF];
      case 5: return this.ppuscroll;
      case 6: return this.ppuaddr;
      default: return this.readBuffer;
    }
  }

  // Nametable space goes through the cartridge (mirroring, four-screen).
  readNametable(address) { return this.bus.ppuNtRead(address & 0x2FFF, this.nametables); }
  peekNametable(address) { return this.bus.ppuNtPeek(address & 0x2FFF, this.nametables); }
  writeNametable(address, data) { this.bus.ppuNtWrite(address & 0x2FFF, data, this.nametables); }

  ppuRead(address) {
    address &= 0x3FFF;
    if (address <= 0x1FFF) return this.bus.ppuReadCartridge(address);
    if (address <= 0x3EFF) return this.readNametable(address & 0x2FFF);
    let paletteAddr = address & 0x001F;
    if ((paletteAddr & 0x03) === 0) paletteAddr &= 0x000F; // $3F10/14/18/1C mirror $3F00/04/08/0C
    return this.paletteRam[paletteAddr];
  }

  ppuWrite(address, data) {
    address &= 0x3FFF;
    if (address <= 0x1FFF) {
      this.bus.ppuWriteCartridge(address, data);
      return;
    }
    if (address <= 0x3EFF) {
      this.writeNametable(address & 0x2FFF, data);
    } else {
      let paletteAddr = address & 0x001F;
      if ((paletteAddr & 0x03) === 0) paletteAddr &= 0x000F;
      this.paletteRam[paletteAddr] = data;
    }
  }

  // Flushes an in-flight v write so only the fetch cadence ever sees the lag.
  flushPendingV() {
    if (this.pendingVDelay > 0) {
      this.pendingVDelay = 0;
      this.v = this.pendingVValue;
      if (!this.fetchesOwnBus()) this.setBusA12(this.v);
    }
  }

  applyPpuMask(val) {
    const wasRendering = (this.ppumask & 0x18) !== 0;
    this.ppumask = val;
    const nowRendering = (this.ppumask & 0x18) !== 0;
    // Disabling rendering mid-scanline latches the secondary-OAM address; the corruption
    // happens when rendering resumes.
    if (wasRendering && !nowRendering && (this.scanline <= 239 || this.scanline === 261)) {
      this.oamCorruptionSeed = this.currentSecondaryOamAddr();
      this.oamCorruptionPending = true;
    }
    // With the fetches stopped the address bus falls back to v, whose bit 12 is fine Y bit 0.
    if (wasRendering && !nowRendering) this.setBusA12(this.v);
  }

  // One PPU dot.
  step() {
    const cycle = ++this.cycle;
    this.dotClock++;

    if (this.a12Watch) this.reportA12ToCartridge();

    // A delayed $2007 read lands on this dot when its countdown runs out (see runDotEvents).
    let dataRead = false;
    if (this.dotEvents) {
      this.runDotEvents();
      dataRead = this.ppuDataReadThisDot;
    }

    const scanline = this.scanline;

    // ---- Post-render and VBlank lines (240-260): the PPU is idle apart from the flags ----
    if (scanline > 239 && scanline !== 261) {
      if (dataRead) this.finishPpuDataRead();
      if (cycle >= 341) {
        this.cycle = 0;
        this.scanline = scanline + 1;
        // nmiVblLevel drops at 261/0, one dot before the $2002 bits clear at dot 1.
        if (scanline === 260) {
          this.nmiVblLevel = false;
          this.updateNmiLine();
        }
      } else if (cycle === 1) {
        if (scanline === 241) {
          // VBlank starts at scanline 241, cycle 1
          this.vblankStarted = true; // marks the frame boundary even when suppressed
          if (!this.suppressVblSet) {
            this.ppustatus |= 0x80;
            this.nmiVblLevel = true;
            this.pendingVblNmiEdge = true;
            this.pendingVblNmiDelay = VBL_NMI_EDGE_DELAY_DOTS;
            this.dotEvents = true;
          }
          this.suppressVblSet = false;
        } else if (scanline === 240 && (this.ppumask & 0x18) !== 0) {
          // The post-render line fetches nothing, so the address bus goes back to carrying v.
          this.setBusA12(this.v);
        }
      }
      return;
    }

    // ---- Visible lines (0-239) and the pre-render line (261) ----
    const renderingEnabled = (this.ppumask & 0x18) !== 0;

    if (this.oamCorruptionPending) this.maybePerformOamCorruption();

    // Shift before sample; gated on bg OR sprites since shifters still run with only sprites shown.
    if (renderingEnabled) {
      const flags = DOT_FLAGS[cycle];
      if (flags !== 0) this.bgFetchAndShiftStep(cycle, flags);
      else if (cycle >= 257 && cycle <= 320) this.spriteFetchAleStep(cycle);
      if (cycle === 257) this.spriteFetchAleStep(cycle); // dot 257 both shifts and starts the sprite fetches
    }
    if (dataRead) this.finishPpuDataRead();

    if (cycle <= 256) {
      // Sprite units clock on pre-render and with rendering off too (free-running counters).
      // (Outside dots 1-256 nothing reads the units' outputs: renderPixel only runs on those dots.)
      if (this.sprActiveCount === 0) {
        this.sprLazyOwed++; // every unit is empty: nothing to draw, they are just owed this dot
        this.sprAnyOut = 0;
      } else {
        this.clockSpriteUnits(renderingEnabled);
      }
      // Evaluation walking all of OAM is what refreshes the DRAM.
      if (cycle === 256 && renderingEnabled) this.oamRefreshAll();

      if (scanline <= 239) {
        if (cycle === 1) this.prepareScanline(scanline);
        this.renderPixel(scanline, cycle - 1);
      }
    }

    if (renderingEnabled) {
      if (cycle <= 256) {
        // Sprite evaluation (65-256) runs with bg OR sprites enabled.
        if (cycle >= 65) {
          if (cycle === 65 && this.evalStartedForScanline !== scanline) {
            this.startSpriteEvaluation(scanline);
            this.evalStartedForScanline = scanline;
          }
          if ((cycle & 1) === 1) {
            // oamBusValueAtCycle() may already have run this step early.
            const expectedSteps = ((cycle - 65) >> 1) + 1;
            if (this.evalStepsExecuted < expectedSteps) {
              this.stepSpriteEvaluation();
              this.evalStepsExecuted++;
            }
          } else if (cycle === 256) {
            this.incrementY(); // Y increments at 256
          }
        }
      } else if (cycle <= 320) {
        if (cycle === 257) {
          this.v = (this.v & ~0x041F) | (this.t & 0x041F); // horizontal t->v copy
        } else if (scanline === 261 && cycle >= 280 && cycle <= 304) {
          this.v = (this.v & ~0x7BE0) | (this.t & 0x7BE0); // vertical copy on pre-render 280-304
        }
        // OAMADDR is held at 0 throughout the sprite-fetch window (257-320).
        this.oamaddr = 0;
        if (((cycle - 257) & 7) === 7) this.fetchSpriteSlot((cycle - 257) >> 3);
      } else if (cycle === 339) {
        // Dot 339 releases the sprite units back to counting.
        this.sprFlushLazy();
        this.sprHalted.fill(0);
      }
    }

    if (cycle >= 339) {
      if (cycle === 339) {
        // Odd-frame dot skip: with rendering on, every other pre-render line ends at dot 339. The
        // decision is made here, and the skip logic sees a $2001 write 2 dots before the rest of
        // the rendering pipeline does.
        if (scanline === 261) {
          const m = (this.pendingMaskDelay > 0 && this.pendingMaskDelay <= 2) ? this.pendingMaskValue : this.ppumask;
          this.skipDotLatched = this.oddFrame && (m & 0x18) !== 0;
        }
      } else if (cycle >= 341 || (scanline === 261 && this.skipDotLatched)) {
        this.cycle = 0;
        if (scanline === 261) {
          this.scanline = 0;
          this.oddFrame = !this.oddFrame;
        } else {
          this.scanline = scanline + 1;
        }
        // Idle dot 0 after a rendered line: the address bus already shows the pattern address of
        // the line's first background fetch. With the background at $1000 this one-dot A12 pulse
        // keeps the low stretch around it too short for the MMC3's filter, which is why that
        // layout still clocks only once a scanline.
        if (renderingEnabled && this.scanline <= 239) this.setBusA12(this.fetchAleAddr(2));
      }
    } else if (cycle === 1 && scanline === 261) {
      // VBlank, sprite-0-hit and overflow all clear here, not at VBlank start.
      this.ppustatus &= ~0xE0;
    }
  }

  // The start-of-dot countdowns that are only occasionally running: the power-on warm-up, delayed
  // $2001/$2006 writes, a delayed $2007 read and the VBlank NMI edge.
  runDotEvents() {
    if (this.warmupDotsRemaining > 0) this.warmupDotsRemaining--;

    if (this.pendingMaskDelay > 0 && --this.pendingMaskDelay === 0) this.applyPpuMask(this.pendingMaskValue);
    if (this.pendingVDelay > 0 && --this.pendingVDelay === 0) {
      this.v = this.pendingVValue;
      if (!this.fetchesOwnBus()) this.setBusA12(this.v);
    }

    if (this.ppuDataReadBusyDots > 0) this.ppuDataReadBusyDots--;
    this.ppuDataReadThisDot = this.ppuDataReadDelay > 0 && --this.ppuDataReadDelay === 0;
    this.ppuDataReadServiced = false;

    if (this.pendingVblNmiDelay > 0 && --this.pendingVblNmiDelay === 0) {
      this.pendingVblNmiEdge = false;
      this.updateNmiLine();
    }

    // Stay armed while anything is still counting; a $2007 read landing on this dot needs the
    // next dot to clear its flags again.
    this.dotEvents = this.warmupDotsRemaining > 0 || this.pendingMaskDelay > 0 || this.pendingVDelay > 0
      || this.ppuDataReadDelay > 0 || this.ppuDataReadThisDot || this.ppuDataReadBusyDots > 0
      || this.pendingVblNmiDelay > 0;
  }

  // The three dots of one CPU cycle. Deep in VBlank with nothing pending a dot only advances the
  // counters, so all three are taken in one go.
  step3() {
    const scanline = this.scanline, cycle = this.cycle;
    if (scanline >= 240 && scanline <= 260 && cycle >= 1 && cycle <= 337 && !this.dotEvents && !this.a12Watch) {
      this.cycle = cycle + 3;
      this.dotClock += 3;
      return;
    }
    this.step();
    this.step();
    this.step();
  }

  // A delayed $2007 read that no fetch hijacked fills the buffer from the requested address; the
  // address increment was held back with it.
  finishPpuDataRead() {
    if (!this.ppuDataReadServiced) {
      const a = this.ppuDataReadAddr;
      this.readBuffer = ((a & 0x3FFF) >= 0x3F00) ? this.peekNametable((a - 0x1000) & 0x2FFF) : this.ppuRead(a);
    }
    if (this.ppuDataIncPending) {
      this.ppuDataIncPending = false;
      this.incrementVramAddressAfterCpuAccess();
    }
  }

  // Latches this scanline's render state at cycle 1.
  prepareScanline(sy) {
    this.rowBackdropPaletteIdx = this.ppuRead(0x3F00) & 0x3F;
    // Sprite units carry their state across scanlines; they are not re-seeded here.
  }

  // Starts evaluation for the scanline after `sy` at cycle 65; evalAddr starts at OAMADDR, not a 4-byte boundary.
  startSpriteEvaluation(sy) {
    this.secondaryOam.fill(0xFF);
    this.evalAddr = this.oamaddr & 0xFF;
    this.evalCopyRemaining = 0;
    this.evalSecCount = 0;
    this.evalSpritesScanned = 0;
    this.evalStepsExecuted = 0;
    this.evalAddrTotalAdvance = 0;
    this.evalSecWriteFrozen = false;
    this.evalOverflowInitialized = false;
    this.evalOverflowState = 0;
    this.evalOverflowFreezeStep = 0;
    this.evalOverflowNWrapped = false;
    this.evalTargetScanline = (sy === 261) ? 0 : sy + 1;
    this.evalActive = true;
    this.evalFirstStep = true;
    this.evalSpriteZeroInRange = false;
  }

  // What $2004 would return `aheadDots` from now; evaluation steps inside the window are run early.
  oamBusValueAtCycle(aheadDots) {
    let target = this.cycle + aheadDots;
    let targetScanline = this.scanline;
    if (target > 340) {
      target -= 341;
      targetScanline++;
      if (targetScanline >= 262) targetScanline = 0;
    }
    const targetVisibleOrPrerender = targetScanline <= 239 || targetScanline === 261;
    const renderingEnabled = (this.ppumask & 0x18) !== 0;
    if (!renderingEnabled || !targetVisibleOrPrerender || target < 0 || target > 340) {
      return this.plainOamRead();
    }
    if (target === 0) {
      // Dot 0: secondary OAM isn't reset until dot 65, so slot 0's old byte still shows.
      return this.secondaryOam[0];
    }
    // Dots 1-64: secondary-OAM clear writes $FF; dot 65 is already evaluation step 1.
    if (target >= 1 && target <= 64) return 0xFF;
    if (target >= 65 && target <= 256) {
      // target==65 can run before the cycle-65 driver has reset evaluation for this scanline.
      if (targetScanline === this.scanline && this.evalStartedForScanline !== this.scanline) {
        this.startSpriteEvaluation(this.scanline);
        this.evalStartedForScanline = this.scanline;
      }
      // Run steps the driver hasn't reached yet and credit them.
      const expectedSteps = Math.min(96, ((Math.min(target, 255) - 65) >> 1) + 1);
      while (this.evalStepsExecuted < expectedSteps) {
        this.stepSpriteEvaluation();
        this.evalStepsExecuted++;
      }
      // Once the pointer laps OAM or 8 sprites are committed, a step's second dot (even target) reads
      // secondary OAM's write address instead of echoing the comparator.
      if ((this.evalSecWriteFrozen || this.evalWasOverflowScanRead) && !this.evalLastStepWasMidCopy && (target & 1) === 0) {
        return this.secondaryOam[(this.evalSecCount * 4) & 0x1F];
      }
      return this.evalLastReadValue;
    }
    if (target >= 257 && target <= 320) {
      const slot = (target - 257) >> 3;
      const into = (target - 257) & 7;
      return this.secondaryOam[(slot * 4 + Math.min(3, into)) & 0x1F];
    }
    // Dots 321-340: the bus settles on secondary OAM slot 0.
    if (target >= 321 && target <= 340) {
      return this.secondaryOam[0];
    }
    return this.plainOamRead();
  }

  // Attribute bytes have no bits 4-3-2; they read as 0.
  plainOamRead() {
    let val = this.oamRead(this.oamaddr);
    if ((this.oamaddr & 0x03) === 2) val &= 0xE3;
    return val;
  }

  // Advances the pointer, halting the whole evaluation if it runs off the end of OAM.
  advanceEvalAddr(delta) {
    const next = this.evalAddr + delta;
    if (next > 0xFF) this.evalActive = false;
    this.evalAddr = next & 0xFF;
    this.evalAddrTotalAdvance += delta;
  }

  // Pre-overflow phases wrap without halting.
  advanceEvalAddrWrap(delta) {
    this.evalAddr = (this.evalAddr + delta) & 0xFF;
    this.evalAddrTotalAdvance += delta;
  }

  // Secondary OAM write pointer reconstructed from the dot: clear (1-64), evaluation (65-256), fetch (257-320).
  currentSecondaryOamAddr() {
    const cycle = this.cycle;
    if (cycle >= 1 && cycle <= 64) return (cycle - 1) >> 1;
    if (cycle >= 65 && cycle <= 256) return (this.evalSecCount * 4) & 0x1F;
    if (cycle >= 257 && cycle <= 320) {
      const slot = (cycle - 257) >> 3;
      const into = (cycle - 257) & 7;
      return (slot * 4 + Math.min(3, into)) & 0x1F;
    }
    return 0;
  }

  maybePerformOamCorruption() {
    if (!this.oamCorruptionPending) return;
    if ((this.ppumask & 0x18) === 0) return;
    if (!(this.scanline <= 239 || this.scanline === 261)) return;
    this.oamCorruptionPending = false;
    const row = (this.oamCorruptionSeed & 0x1F) * 8;
    for (let i = 0; i < 8; i++) this.oamWrite(row + i, this.oamRead(i));
    this.secondaryOam[this.oamCorruptionSeed & 0x1F] = this.secondaryOam[0];
  }

  stepSpriteEvaluation() {
    if (!this.evalActive) return;
    const tall = (this.ppuctrl & 0x20) !== 0;
    const spriteHeight = tall ? 16 : 8;

    // Captured pre-step: the step confirming the 8th sprite is still a fresh comparator read.
    const wasOverflowScanBeforeThisStep = this.evalCopyRemaining === 0 && this.evalSecCount >= 8;

    const m = this.evalAddr & 0x03;
    let val = this.oamRead(this.evalAddr);
    if (m === 2) val &= 0xE3; // attribute bits 2-4 don't exist
    this.evalLastReadValue = val;
    this.evalWasOverflowScanRead = wasOverflowScanBeforeThisStep;

    // Mid-copy first: evalSecCount hits 8 as soon as the 8th sprite is found, but its 3 remaining bytes still copy.
    this.evalLastStepWasMidCopy = this.evalCopyRemaining > 0;
    if (this.evalCopyRemaining > 0) {
      this.secondaryOam[(this.evalSecCount - 1) * 4 + (4 - this.evalCopyRemaining)] = val;
      this.advanceEvalAddrWrap(1);
      this.evalCopyRemaining--;
    } else if (this.evalSecWriteFrozen) {
      // All 64 objects have been looked at: the remaining steps only read Y bytes and step n,
      // finding nothing more (otherwise a line with fewer than 8 sprites would count its first
      // ones twice and raise overflow).
      this.evalAddr = (this.evalAddr + 4) & 0xFF & 0xFC;
      this.evalAddrTotalAdvance += 4;
    } else if (this.evalSecCount < 8) {
      this.secondaryOam[this.evalSecCount * 4] = val; // speculative Y copy
      // OAM Y is the top row minus 1 (Y=0 first displays on scanline 1).
      const diff = this.evalTargetScanline - (val + 1);
      const inRange = diff >= 0 && diff < spriteHeight;
      this.evalSpritesScanned++;
      // Only the first object decided can be sprite zero.
      if (this.evalFirstStep && inRange) this.evalSpriteZeroInRange = true;
      this.evalFirstStep = false;
      if (inRange) {
        this.evalCopyRemaining = 3;
        this.evalSecCount++;
        this.advanceEvalAddr(1);
      } else {
        // Out of range: realign to a 4-byte boundary.
        this.evalAddr = (this.evalAddr + 4) & 0xFF & 0xFC;
        this.evalAddrTotalAdvance += 4;
      }
      if (this.evalAddrTotalAdvance >= 256 && this.evalSecCount < 8) this.evalSecWriteFrozen = true;
    } else {
      const diff = this.evalTargetScanline - (val + 1);
      const inRange = diff >= 0 && diff < spriteHeight;
      // Only honored on n's first lap.
      if (inRange && !this.evalOverflowNWrapped) this.ppustatus |= 0x20;

      if (!this.evalOverflowInitialized) {
        // m starts from evalAddr's low bits, not 0, since a misaligned start stays misaligned.
        this.evalOverflowN = (this.evalAddr >> 2) & 0x3F;
        this.evalOverflowM = this.evalAddr & 0x03;
        this.evalOverflowState = 0;
        this.evalOverflowInitialized = true;
      }
      // State 0 bumps n and m together (the overflow bug); the first hit triggers 3 confirmation
      // reads at m=1,2,0 with n fixed, then m pins to 0.
      const prevOverflowState = this.evalOverflowState;
      const nBeforeAdvance = this.evalOverflowN;
      if (prevOverflowState === 2) {
        this.evalOverflowN = (this.evalOverflowN + 1) & 0x3F;
      } else if (prevOverflowState === 1) {
        this.evalOverflowM = CONFIRM_M[this.evalOverflowFreezeStep];
        this.evalOverflowFreezeStep++;
        if (this.evalOverflowFreezeStep === 3) this.evalOverflowState = 2;
      } else {
        this.evalOverflowN = (this.evalOverflowN + 1) & 0x3F;
        this.evalOverflowM = (this.evalOverflowM + 1) & 0x03;
      }
      if (this.evalOverflowN < nBeforeAdvance) this.evalOverflowNWrapped = true;
      if (inRange && prevOverflowState === 0) {
        this.evalOverflowState = 1;
        this.evalOverflowFreezeStep = 0;
      }
      this.evalAddr = (this.evalOverflowN * 4 + this.evalOverflowM) & 0xFF;
      this.evalAddrTotalAdvance += 5;
    }
  }

  // Loads a sprite unit at the last dot of its slot (264,272,...,320) so PPUCTRL is sampled as
  // late as real timing allows; an unclaimed ($FF) slot loads transparent.
  fetchSpriteSlot(slot) {
    this.sprFlushLazy();
    this.loadSpriteSlot(slot);
    this.sprClassifyUnit(slot);
  }

  loadSpriteSlot(slot) {
    const base = slot * 4;
    const y = this.secondaryOam[base];
    const n = slot;
    this.sprIsZero[n] = ((slot === 0) && (y !== 0xFF) && this.evalSpriteZeroInRange) ? 1 : 0;

    if (y === 0xFF) {
      this.sprCounter[n] = 0xFF;
      this.sprShiftLo[n] = 0;
      this.sprShiftHi[n] = 0;
      this.sprAttrLatch[n] = 0;
      return;
    }

    const attr = this.secondaryOam[base + 2];
    const spriteX = this.secondaryOam[base + 3];

    const tall = (this.ppuctrl & 0x20) !== 0;
    const spriteHeight = tall ? 16 : 8;
    const flipH = (attr & 0x40) !== 0;

    // The fetch comparator uses the raw 8-bit scanline counter, so pre-render acts as line 5 (261 & 255).
    const row = (this.scanline & 0xFF) - y;
    // Height comes from PPUCTRL now, not at evaluation.
    this.sprCounter[n] = spriteX;
    this.sprAttrLatch[n] = attr;
    if (row < 0 || row >= spriteHeight) {
      this.sprShiftLo[n] = 0;
      this.sprShiftHi[n] = 0;
      return;
    }

    // Horizontal flip is applied at load (reversed bit order). Data comes from the bus-level fetch dots.
    const lo = this.sprFetchLo;
    const hi = this.sprFetchHi;
    this.sprShiftLo[n] = flipH ? reverseByte(lo) : lo;
    this.sprShiftHi[n] = flipH ? reverseByte(hi) : hi;
  }

  // One dot of the sprite units: count down to X, then halt and shift one pixel per dot.
  clockSpriteUnits(renderingEnabled) {
    const halted = this.sprHalted, counter = this.sprCounter, out = this.sprPixelOut;
    const lo = this.sprShiftLo, hi = this.sprShiftHi;
    // Units with empty shifters output nothing; they are just owed this dot (see sprFlushLazy).
    this.sprLazyOwed++;
    const active = this.sprActive, count = this.sprActiveCount;
    let any = 0;
    for (let k = 0; k < count; k++) {
      const i = active[k];
      if (halted[i] === 0) {
        if (counter[i] !== 0) { counter[i]--; out[i] = 0; continue; }
        halted[i] = 1;
      }
      // Counters free-run through forced blank but shifters stall.
      if (!renderingEnabled) { out[i] = 0; continue; }
      const b0 = (lo[i] >> 7) & 1;
      const b1 = (hi[i] >> 7) & 1;
      const px = (b1 << 1) | b0;
      out[i] = px;
      any |= px;
      lo[i] = (lo[i] << 1) & 0xFF;
      hi[i] = (hi[i] << 1) & 0xFF;
    }
    this.sprAnyOut = any;
  }

  // Renders one pixel per dot and sets sprite-0-hit at its real x-position.
  renderPixel(sy, x) {
    // PPUMASK bits are sampled per dot, not per scanline.
    const mask = this.ppumask;
    const showBackground = (mask & 0x08) !== 0;
    const showSprites = (mask & 0x10) !== 0;
    const showLeftBackground = (mask & 0x02) !== 0;
    const showLeftSprites = (mask & 0x04) !== 0;
    const pal = this.paletteRam;

    // Emphasis and greyscale are sampled live from PPUMASK (see currentPaletteRgb).
    const emphasis = ((mask >> 5) & 0x07) * 64;
    const greyMask = (mask & 0x01) !== 0 ? 0x30 : 0x3F;
    let rgb;
    let bgOpaque;
    if (!showBackground || (x < 8 && !showLeftBackground)) {
      rgb = PALETTE_ABGR[emphasis + (this.rowBackdropPaletteIdx & greyMask)];
      bgOpaque = false;
    } else {
      // fineX selects this dot's bit from the 16-bit shifters, same mux as hardware.
      const bit = 15 - this.fineX;
      const pixelVal = (((this.bgShiftPatternHi >> bit) & 1) << 1) | ((this.bgShiftPatternLo >> bit) & 1);
      const paletteGroup = (((this.bgShiftAttrHi >> bit) & 1) << 1) | ((this.bgShiftAttrLo >> bit) & 1);

      // Same as ppuRead($3F00 + ...): entries 0 of each group mirror down to $3F00/04/08/0C.
      const paletteIndex = (pixelVal === 0) ? (pal[0] & 0x3F) : (pal[paletteGroup * 4 + pixelVal] & 0x3F);
      rgb = PALETTE_ABGR[emphasis + (paletteIndex & greyMask)];
      bgOpaque = pixelVal !== 0;
    }
    // Evaluation runs with only bg enabled, so the sprite-show gate lives here.
    if (showSprites && this.sprAnyOut !== 0 && (x >= 8 || showLeftSprites)) {
      // The topmost opaque sprite wins outright and then faces the background alone; a lower sprite
      // never shows through. Sprite-0-hit fires regardless of who wins.
      const out = this.sprPixelOut, attrLatch = this.sprAttrLatch, isZero = this.sprIsZero;
      let topmostResolved = false;
      for (let n = 0; n < MAX_ROW_SPRITES; n++) {
        const pixelVal = out[n];
        if (pixelVal === 0) continue;

        // Never fires at x=255, and only for secondary-OAM slot 0.
        if (isZero[n] !== 0 && bgOpaque && x !== 255) this.ppustatus |= 0x40;

        if (topmostResolved) continue; // keep scanning only for sprite-0-hit
        topmostResolved = true;

        if ((attrLatch[n] & 0x20) !== 0 && bgOpaque) continue; // no lower sprite gets a turn

        // pixelVal is 1-3 here, so $3F10 + n never hits a mirrored entry.
        const paletteIndex = pal[0x10 + (attrLatch[n] & 0x03) * 4 + pixelVal] & 0x3F;
        rgb = PALETTE_ABGR[emphasis + (paletteIndex & greyMask)];
      }
    }

    this.framebuffer[sy * VIEW_WIDTH + x] = rgb;
  }
}

function reverseByte(b) {
  let r = 0;
  for (let i = 0; i < 8; i++) r |= ((b >> i) & 1) << (7 - i);
  return r;
}

PPU.POWER_ON_STATUS = POWER_ON_STATUS;
PPU.VIEW_WIDTH = VIEW_WIDTH;
PPU.VIEW_HEIGHT = VIEW_HEIGHT;
NES.PPU = PPU;
})(typeof globalThis !== "undefined" ? globalThis : this);
