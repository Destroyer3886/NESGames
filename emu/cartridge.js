// Cartridge + mappers - JavaScript port of Cartridge.java, Mapper.java, MapperDiscrete.java,
// MapperHomebrew.java, MapperMMC1.java, MapperMMC2.java, MapperMMC3.java and MapperMMC5.java
// from the Java NES emulator.
(function (global) {
"use strict";
const NES = global.NES || (global.NES = {});

// How the four logical 1KB nametables fold onto physical VRAM.
const HORIZONTAL = 0, VERTICAL = 1, SINGLE_SCREEN_LOW = 2, SINGLE_SCREEN_HIGH = 3, FOUR_SCREEN = 4;

// Power-on RAM pattern "$00 $00 $00 $00 $FF $FF $FF $FF" repeating: the dominant pattern on
// real consoles and the one FCEUX uses.
function fillPowerOnPattern(mem) {
  for (let i = 0; i < mem.length; i++) mem[i] = (i & 4) !== 0 ? 0xFF : 0x00;
}

function wrap(bank, count) {
  if (count <= 0) return 0;
  if ((count & (count - 1)) === 0) return bank & (count - 1);
  return ((bank % count) + count) % count;
}

// Base class for every board: owns the register state and decides which physical ROM/RAM byte
// (if any) answers each bus access, via four 8KB PRG slots and eight 1KB CHR slots whose bank
// numbers wrap to the ROM size like real address lines. cpuRead() returns -1 for open bus.
class Mapper {
  constructor() {
    this.cart = null;
    this.cpu = null;
    this.prgRom = null;
    this.chrMem = null;      // CHR ROM, or CHR RAM when chrIsRam
    this.chrIsRam = false;
    this.prgRam = null;      // may be zero-length when the board has no work RAM
    this.submapper = 0;

    // Byte offsets into prgRom for each 8KB CPU slot, and into chrMem for each 1KB PPU slot
    this.prgOffset = [0, 0, 0, 0];
    this.chrOffset = [0, 0, 0, 0, 0, 0, 0, 0];
    // Physical 1KB nametable page for each logical table: 0/1 are the console's CIRAM, 2/3 the
    // extra 2KB on a four-screen board.
    this.ntPage = [0, 1, 0, 1];

    this.prgRamEnabled = true;
    this.prgRamWritable = true;
    this.prgRamOffset = 0; // bank offset for the $6000-$7FFF window
  }

  // Names of the subclass's own scalar register fields (saved/restored with savestates).
  stateFields() { return []; }

  init(cart) {
    this.cart = cart;
    this.prgRom = cart.prgRom;
    this.chrMem = cart.chrMem;
    this.chrIsRam = cart.chrIsRam;
    this.prgRam = cart.prgRam;
    this.submapper = cart.submapper;
    this.setMirroring(cart.headerMirroring());
  }

  connectCPU(cpu) { this.cpu = cpu; }

  // Power-on state: registers to their reset values and the PRG/CHR slot tables rebuilt from them.
  reset() {}
  name() { return "?"; }

  // ---- bank helpers ----
  prgCount8k() { return (this.prgRom.length / 8192) | 0; }
  prgCount16k() { return (this.prgRom.length / 16384) | 0; }
  prgCount32k() { return Math.max((this.prgRom.length / 32768) | 0, 1); }
  chrCount1k() { return (this.chrMem.length / 1024) | 0; }

  setPrg8k(slot, bank) { this.prgOffset[slot] = wrap(bank, this.prgCount8k()) * 8192; }
  setPrg16k(half, bank) {
    const b = wrap(bank, this.prgCount16k()) * 16384;
    this.prgOffset[half * 2] = b;
    this.prgOffset[half * 2 + 1] = b + 8192;
  }
  setPrg32k(bank) {
    const b = wrap(bank, this.prgCount32k()) * 32768;
    for (let i = 0; i < 4; i++) this.prgOffset[i] = (b + i * 8192) % Math.max(this.prgRom.length, 1);
  }
  setChr1k(slot, bank) { this.chrOffset[slot] = wrap(bank, this.chrCount1k()) * 1024; }
  setChr2k(slot2k, bank) {
    const b = wrap(bank, (this.chrMem.length / 2048) | 0) * 2048;
    this.chrOffset[slot2k * 2] = b;
    this.chrOffset[slot2k * 2 + 1] = b + 1024;
  }
  setChr4k(half, bank) {
    const b = wrap(bank, (this.chrMem.length / 4096) | 0) * 4096;
    for (let i = 0; i < 4; i++) this.chrOffset[half * 4 + i] = b + i * 1024;
  }
  setChr8k(bank) {
    const b = wrap(bank, (this.chrMem.length / 8192) | 0) * 8192;
    for (let i = 0; i < 8; i++) this.chrOffset[i] = (b + i * 1024) % Math.max(this.chrMem.length, 1);
  }

  setMirroring(m) {
    const nt = this.ntPage;
    switch (m) {
      case HORIZONTAL: nt[0] = 0; nt[1] = 0; nt[2] = 1; nt[3] = 1; break;
      case VERTICAL: nt[0] = 0; nt[1] = 1; nt[2] = 0; nt[3] = 1; break;
      case SINGLE_SCREEN_LOW: nt[0] = nt[1] = nt[2] = nt[3] = 0; break;
      case SINGLE_SCREEN_HIGH: nt[0] = nt[1] = nt[2] = nt[3] = 1; break;
      case FOUR_SCREEN: nt[0] = 0; nt[1] = 1; nt[2] = 2; nt[3] = 3; break;
    }
  }

  // ---- CPU side ----
  cpuRead(addr) {
    if (addr >= 0x8000) return this.prgRom[this.prgOffset[(addr >> 13) & 3] + (addr & 0x1FFF)];
    if (addr >= 0x6000 && this.prgRam.length > 0 && this.prgRamEnabled) return this.prgRam[this.prgRamIndex(addr)];
    return -1;
  }

  // Side-effect-free read for the memory viewer.
  cpuPeek(addr) { return this.cpuRead(addr); }

  prgRamIndex(addr) { return (this.prgRamOffset + (addr & 0x1FFF)) % this.prgRam.length; }

  cpuWrite(addr, data) {
    if (addr >= 0x8000) this.writeRegister(addr, data & 0xFF);
    else if (addr >= 0x6000) this.writePrgRam(addr, data & 0xFF);
  }
  writePrgRam(addr, data) {
    if (this.prgRam.length > 0 && this.prgRamEnabled && this.prgRamWritable) this.prgRam[this.prgRamIndex(addr)] = data;
  }
  // $8000-$FFFF writes: the mapper's own registers
  writeRegister(addr, data) {}

  // Discrete-board bus conflict: the ROM is still enabled during the write, so the latch sees
  // data AND the ROM byte (the ROM wins on zeros).
  busConflict(addr, data) {
    return data & this.prgRom[this.prgOffset[(addr >> 13) & 3] + (addr & 0x1FFF)];
  }

  // Writes to $2000-$3FFF, seen by boards that snoop the CPU bus for PPU register writes.
  cpuBusSnoop(addr, data) {}
  // One CPU (M2) cycle elapsed - for boards with cycle-counting timers or audio.
  cpuClock() {}

  // ---- PPU side ----
  chrLookup(addr) { return this.chrMem[this.chrOffset[(addr >> 10) & 7] + (addr & 0x3FF)]; }
  chrRead(addr) { return this.chrLookup(addr); }
  chrPeek(addr) { return this.chrLookup(addr); }
  chrWrite(addr, data) {
    if (this.chrIsRam) this.chrMem[this.chrOffset[(addr >> 10) & 7] + (addr & 0x3FF)] = data;
  }

  ntIndex(addr) { return this.ntPage[(addr >> 10) & 3] * 1024 + (addr & 0x3FF); }
  // Nametable space ($2000-$2FFF). ciram is the PPU's own 4KB nametable RAM.
  ntRead(addr, ciram) { return ciram[this.ntIndex(addr)]; }
  ntPeek(addr, ciram) { return ciram[this.ntIndex(addr)]; }
  ntWrite(addr, data, ciram) { ciram[this.ntIndex(addr)] = data; }

  // PPU address line A12 changed level (MMC3-style scanline counters). A board that overrides
  // this must also return true from usesPpuA12(), or the PPU will not track the line for it.
  ppuA12(high) {}
  usesPpuA12() { return false; }

  // Expansion audio, on the same scale as the APU mixer's 0..~1 output
  audioOutput() { return 0.0; }

  // ---- state (TAS greenzone snapshots) ----
  saveState() {
    const s = {
      prgOffset: this.prgOffset.slice(),
      chrOffset: this.chrOffset.slice(),
      ntPage: this.ntPage.slice(),
      prgRamEnabled: this.prgRamEnabled,
      prgRamWritable: this.prgRamWritable,
      prgRamOffset: this.prgRamOffset
    };
    const fields = this.stateFields();
    for (let i = 0; i < fields.length; i++) s[fields[i]] = this[fields[i]];
    return s;
  }
  loadState(s) {
    for (let i = 0; i < 4; i++) this.prgOffset[i] = s.prgOffset[i];
    for (let i = 0; i < 8; i++) this.chrOffset[i] = s.chrOffset[i];
    for (let i = 0; i < 4; i++) this.ntPage[i] = s.ntPage[i];
    this.prgRamEnabled = s.prgRamEnabled;
    this.prgRamWritable = s.prgRamWritable;
    this.prgRamOffset = s.prgRamOffset;
    const fields = this.stateFields();
    for (let i = 0; i < fields.length; i++) this[fields[i]] = s[fields[i]];
  }
}

// ---------------------------------------------------------------------------------------------
// Nintendo's discrete-logic boards: a 74-series latch (or nothing) clocked only from /ROMSEL
// and R/W, so the ROM is still enabled during writes and the latch captures (data AND ROM byte).
// NES 2.0 submapper 1 = no bus conflicts, 2 = conflicts; submapper 0 defaults to the licensed board.
// ---------------------------------------------------------------------------------------------

// Mapper 0: NROM-128/NROM-256, and the homebrew NROM-368: 46KB of PRG visible at $4800-$FFFF,
// stored as three 16KB units laid over $4000-$FFFF (the console's own registers hide the first 2KB).
class MapperNROM extends Mapper {
  nrom368() { return this.prgRom.length === 49152; }
  name() { return this.nrom368() ? "NROM-368" : this.prgRom.length > 16384 ? "NROM-256" : "NROM-128"; }
  cpuRead(addr) {
    if (this.nrom368()) return addr >= 0x4800 ? this.prgRom[addr - 0x4000] : -1;
    return super.cpuRead(addr);
  }
  reset() {
    if (this.nrom368()) {
      for (let i = 0; i < 4; i++) this.prgOffset[i] = 0x4000 + i * 8192;
    } else {
      this.setPrg16k(0, 0);
      this.setPrg16k(1, 1); // wraps to bank 0 on NROM-128, mirroring $8000 at $C000
    }
    this.setChr8k(0);
    this.setMirroring(this.cart.headerMirroring());
  }
}

// Mappers 2 (UNROM/UOROM), 94 (UN1ROM) and 180 (UNROM variant): 16KB PRG bank select, CHR RAM.
class MapperUxROM extends Mapper {
  constructor(id) { super(); this.id = id; this.bank = 0; }
  stateFields() { return ["bank"]; }
  name() {
    switch (this.id) {
      case 94: return "UN1ROM";
      case 180: return "UNROM (reversed, mapper 180)";
      default: return this.prgRom.length > 131072 ? "UOROM" : "UNROM";
    }
  }
  busConflicts() { return this.submapper !== 1; }
  reset() {
    this.bank = 0;
    this.setChr8k(0);
    this.setMirroring(this.cart.headerMirroring());
    this.apply();
  }
  apply() {
    if (this.id === 180) { this.setPrg16k(0, 0); this.setPrg16k(1, this.bank); }
    else { this.setPrg16k(0, this.bank); this.setPrg16k(1, -1); }
  }
  writeRegister(addr, data) {
    if (this.busConflicts()) data = this.busConflict(addr, data);
    this.bank = this.id === 94 ? (data >> 2) & 0x07 : data & 0x0F;
    this.apply();
  }
}

// Mapper 3 (CNROM) and 185 (CNROM with the CHR-disable copy protection): 8KB CHR bank select, fixed 32KB PRG.
class MapperCNROM extends Mapper {
  constructor(protection) { super(); this.protection = protection; this.latch = 0; this.chrEnabled = true; }
  stateFields() { return ["latch", "chrEnabled"]; }
  name() { return this.protection ? "CNROM (CHR-disable protection, mapper 185)" : "CNROM"; }
  busConflicts() { return this.submapper !== 1; }
  reset() {
    this.latch = 0;
    this.chrEnabled = !this.protection; // a mapper-185 game must write the "right" value first
    this.setPrg32k(0);
    this.setChr8k(0);
    this.setMirroring(this.cart.headerMirroring());
  }
  writeRegister(addr, data) {
    if (this.busConflicts()) data = this.busConflict(addr, data);
    this.latch = data;
    this.setChr8k(data & 0x03);
    if (this.protection) {
      // Security diodes compare two data bits against the board wiring.
      if (this.submapper >= 4 && this.submapper <= 7) this.chrEnabled = (data & 0x03) === (this.submapper - 4);
      else this.chrEnabled = (data & 0x0F) !== 0 && data !== 0x13;
    }
  }
  chrRead(addr) { return this.chrEnabled ? this.chrLookup(addr) : 0xFF; } // disabled ROM: PPU open bus
  chrPeek(addr) { return this.chrEnabled ? this.chrLookup(addr) : 0xFF; }
}

// Mapper 7: AMROM/ANROM/AOROM, 32KB PRG bank select + single-screen nametable select.
class MapperAxROM extends Mapper {
  constructor() { super(); this.latch = 0; }
  stateFields() { return ["latch"]; }
  name() { return this.prgRom.length > 131072 ? "AOROM" : "ANROM/AMROM"; }
  reset() {
    this.latch = 0;
    this.setPrg32k(0);
    this.setChr8k(0);
    this.setMirroring(SINGLE_SCREEN_LOW);
  }
  writeRegister(addr, data) {
    if (this.submapper === 2) data = this.busConflict(addr, data);
    this.latch = data;
    this.setPrg32k(data & 0x0F);
    this.setMirroring((data & 0x10) !== 0 ? SINGLE_SCREEN_HIGH : SINGLE_SCREEN_LOW);
  }
}

// Mapper 13: CPROM (Videomation). 32KB fixed PRG, 16KB CHR RAM: $0000-$0FFF fixed to the
// first 4KB, $1000-$1FFF selects one of four 4KB pages.
class MapperCPROM extends Mapper {
  constructor() { super(); this.latch = 0; }
  stateFields() { return ["latch"]; }
  name() { return "CPROM"; }
  reset() {
    this.latch = 0;
    this.setPrg32k(0);
    this.setChr4k(0, 0);
    this.setChr4k(1, 0);
    this.setMirroring(this.cart.headerMirroring());
  }
  writeRegister(addr, data) {
    if (this.submapper !== 1) data = this.busConflict(addr, data);
    this.latch = data;
    this.setChr4k(1, data & 0x03);
  }
}

// Mapper 34: Nintendo's BNROM (32KB PRG latch, CHR RAM, bus conflicts) and AVE's NINA-001
// (CHR ROM, PRG RAM, registers at $7FFD-$7FFF inside the RAM).
class MapperBNROM extends Mapper {
  constructor() { super(); this.nina = false; this.prgBank = 0; this.chr0 = 0; this.chr1 = 0; }
  stateFields() { return ["prgBank", "chr0", "chr1"]; }
  name() { return this.nina ? "NINA-001 (mapper 34)" : "BNROM"; }
  init(cart) {
    super.init(cart);
    this.nina = this.submapper === 1 || (this.submapper === 0 && !this.chrIsRam);
  }
  reset() {
    this.prgBank = this.chr0 = this.chr1 = 0;
    this.setMirroring(this.cart.headerMirroring());
    this.apply();
  }
  apply() {
    this.setPrg32k(this.prgBank);
    if (this.nina) { this.setChr4k(0, this.chr0); this.setChr4k(1, this.chr1); } else this.setChr8k(0);
  }
  writeRegister(addr, data) {
    if (this.nina) return; // NINA-001 has no registers in ROM space
    data = this.busConflict(addr, data);
    this.prgBank = data & 0x03;
    this.apply();
  }
  writePrgRam(addr, data) {
    super.writePrgRam(addr, data);
    if (!this.nina) return;
    switch (addr) {
      case 0x7FFD: this.prgBank = data & 0x01; this.apply(); break;
      case 0x7FFE: this.chr0 = data & 0x0F; this.apply(); break;
      case 0x7FFF: this.chr1 = data & 0x0F; this.apply(); break;
      default: break;
    }
  }
}

// Mapper 66: GNROM/MHROM. One latch: bits 4-5 pick a 32KB PRG bank, bits 0-1 an 8KB CHR bank.
class MapperGxROM extends Mapper {
  constructor() { super(); this.latch = 0; }
  stateFields() { return ["latch"]; }
  name() { return this.prgRom.length <= 65536 && this.chrMem.length <= 16384 ? "MHROM" : "GNROM"; }
  reset() {
    this.latch = 0;
    this.setPrg32k(0);
    this.setChr8k(0);
    this.setMirroring(this.cart.headerMirroring());
  }
  writeRegister(addr, data) {
    if (this.submapper !== 1) data = this.busConflict(addr, data);
    this.latch = data;
    this.setPrg32k((data >> 4) & 0x03);
    this.setChr8k(data & 0x03);
  }
}

// ---------------------------------------------------------------------------------------------
// Boards outside Nintendo's own catalogue (used by homebrew and test ROMs).
// ---------------------------------------------------------------------------------------------

// Mapper 11: Color Dreams. One latch over $8000-$FFFF: bits 0-1 pick a 32KB PRG bank, bits 4-7
// an 8KB CHR bank, with bus conflicts.
class MapperColorDreams extends Mapper {
  constructor() { super(); this.latch = 0; }
  stateFields() { return ["latch"]; }
  name() { return "Color Dreams (mapper 11)"; }
  reset() {
    this.latch = 0;
    this.setPrg32k(0);
    this.setChr8k(0);
    this.setMirroring(this.cart.headerMirroring());
  }
  writeRegister(addr, data) {
    if (this.submapper !== 1) data = this.busConflict(addr, data);
    this.latch = data;
    this.setPrg32k(data & 0x03);
    this.setChr8k((data >> 4) & 0x0F);
  }
}

// Mapper 22: Konami VRC2a. Two switchable 8KB PRG banks at $8000/$A000 (the last two banks are
// fixed above them), eight 1KB CHR banks each written as a low and a high nibble, and a mirroring
// bit. On this board the register address lines are swapped (CPU A1 drives the chip's A0 and vice
// versa) and the chip's lowest CHR bank output is unconnected, so every CHR bank number is used
// shifted right by one.
class MapperVRC2a extends Mapper {
  constructor() { super(); this.prg0 = 0; this.prg1 = 0; this.mirror = 0; this.chr = [0, 0, 0, 0, 0, 0, 0, 0]; }
  stateFields() { return ["prg0", "prg1", "mirror"]; }
  name() { return "VRC2a (mapper 22)"; }
  reset() {
    this.prg0 = this.prg1 = this.mirror = 0;
    this.chr.fill(0);
    this.apply();
  }
  apply() {
    this.setPrg8k(0, this.prg0);
    this.setPrg8k(1, this.prg1);
    this.setPrg8k(2, -2);
    this.setPrg8k(3, -1);
    for (let i = 0; i < 8; i++) this.setChr1k(i, this.chr[i] >> 1);
    this.setMirroring((this.mirror & 1) !== 0 ? HORIZONTAL : VERTICAL);
  }
  writeRegister(addr, data) {
    const sub = ((addr & 2) >> 1) | ((addr & 1) << 1); // A0/A1 swapped
    const chr = this.chr;
    switch (addr & 0xF000) {
      case 0x8000: this.prg0 = data & 0x1F; break;
      case 0x9000: this.mirror = data & 0x01; break; // VRC2 only latches bit 0
      case 0xA000: this.prg1 = data & 0x1F; break;
      case 0xB000: case 0xC000: case 0xD000: case 0xE000: {
        const idx = ((addr >> 12) - 0xB) * 2 + (sub >> 1);
        if ((sub & 1) === 0) chr[idx] = (chr[idx] & 0xF0) | (data & 0x0F);
        else chr[idx] = (chr[idx] & 0x0F) | ((data & 0x0F) << 4);
        break;
      }
      default: break;
    }
    this.apply();
  }
  saveState() { const s = super.saveState(); s.chr = this.chr.slice(); return s; }
  loadState(s) { super.loadState(s); for (let i = 0; i < 8; i++) this.chr[i] = s.chr[i]; }
}

// Mapper 28: Action 53 (homebrew multicart board). A register-select latch at $5000-$5FFF chooses
// which of four registers a write to $8000-$FFFF reaches: $00 CHR RAM bank, $01 inner PRG bank,
// $80 mode (mirroring, PRG layout, outer bank size) and $81 outer PRG bank. 32KB of CHR RAM.
class MapperAction53 extends Mapper {
  constructor() { super(); this.select = 0; this.chrBank = 0; this.inner = 0; this.mode = 0; this.outer = 0; }
  stateFields() { return ["select", "chrBank", "inner", "mode", "outer"]; }
  name() { return "Action 53 (mapper 28)"; }
  reset() {
    // Only the outer bank is guaranteed at power-on (all ones, so the last 16KB sits at $C000)
    this.select = 0; this.chrBank = 0; this.inner = 0x0F; this.mode = 0x0C; this.outer = 0x3F;
    this.apply();
  }
  apply() {
    const mode = this.mode, inner = this.inner;
    this.setChr8k(this.chrBank & 0x03);
    const size = (mode >> 4) & 0x03;
    const mask = (2 << size) - 1; // inner bank bits that replace outer bank bits, in 16KB units
    const out16 = this.outer << 1;
    let lo, hi;
    switch ((mode >> 2) & 0x03) {
      case 2: // $8000 fixed to the outer bank's first 16KB, $C000 switchable
        lo = out16;
        hi = (out16 & ~mask) | (inner & mask);
        break;
      case 3: // $8000 switchable, $C000 fixed to the outer bank's last 16KB
        lo = (out16 & ~mask) | (inner & mask);
        hi = out16 | 1;
        break;
      default: // 32KB banks
        lo = (out16 & ~mask) | ((inner << 1) & mask);
        hi = lo | 1;
        break;
    }
    this.setPrg16k(0, lo);
    this.setPrg16k(1, hi);
    switch (mode & 0x03) {
      case 0: this.setMirroring(SINGLE_SCREEN_LOW); break;
      case 1: this.setMirroring(SINGLE_SCREEN_HIGH); break;
      case 2: this.setMirroring(VERTICAL); break;
      default: this.setMirroring(HORIZONTAL); break;
    }
  }
  cpuWrite(addr, data) {
    if (addr >= 0x5000 && addr <= 0x5FFF) { this.select = data & 0x81; return; }
    super.cpuWrite(addr, data);
  }
  writeRegister(addr, data) {
    switch (this.select) {
      case 0x00:
        this.chrBank = data & 0x03;
        // one-screen select rides on bit 4
        if ((this.mode & 0x02) === 0) this.mode = (this.mode & ~0x01) | ((data >> 4) & 0x01);
        break;
      case 0x01:
        this.inner = data & 0x0F;
        if ((this.mode & 0x02) === 0) this.mode = (this.mode & ~0x01) | ((data >> 4) & 0x01);
        break;
      case 0x80: this.mode = data & 0x3F; break;
      default: this.outer = data & 0x3F; break;
    }
    this.apply();
  }
}

// ---------------------------------------------------------------------------------------------
// Mapper 1: Nintendo MMC1 (SxROM family) and mapper 155 (MMC1A, whose PRG RAM can't be disabled
// by the PRG register): a serial chip where five $8000-$FFFF writes shift in one bit each (the
// fifth latching into the register picked by address bits 14-13), bit 7 resets the shifter and
// forces PRG mode 3, and writes on consecutive CPU cycles are ignored after the first. The CHR
// registers' upper bits also drive SNROM's PRG RAM /CE, SUROM/SXROM's PRG A18 and SOROM/SXROM's
// PRG RAM bank, taken from whichever CHR register PPU A12 currently selects.
// ---------------------------------------------------------------------------------------------
class MapperMMC1 extends Mapper {
  constructor(mmc1a) {
    super();
    this.mmc1a = mmc1a;
    this.shift = 0; this.shiftCount = 0;
    this.control = 0x0C; this.chr0 = 0; this.chr1 = 0; this.prg = 0;
    this.chrA12 = false; // level of PPU A12 at the last CHR/nametable fetch
    this.lastWriteCycle = -10;
  }
  stateFields() { return ["shift", "shiftCount", "control", "chr0", "chr1", "prg", "chrA12", "lastWriteCycle"]; }

  name() {
    if (this.mmc1a) return "MMC1A (mapper 155)";
    if (this.prgRom.length >= 524288) return this.prgRam.length >= 32768 ? "SXROM (MMC1)" : "SUROM (MMC1)";
    if (this.chrIsRam) {
      if (this.prgRam.length >= 16384) return "SOROM (MMC1)";
      return this.prgRam.length > 0 ? "SNROM (MMC1)" : "SGROM (MMC1)";
    }
    return this.prgRam.length > 0 ? "SKROM (MMC1)" : "SLROM (MMC1)";
  }

  reset() {
    this.shift = 0; this.shiftCount = 0;
    this.control = 0x0C; this.chr0 = 0; this.chr1 = 0; this.prg = 0;
    this.chrA12 = false;
    this.lastWriteCycle = -10;
    this.apply();
  }

  writeRegister(addr, data) {
    const cycle = this.cpu !== null ? this.cpu.totalCycles : 0;
    const consecutive = cycle === this.lastWriteCycle + 1;
    this.lastWriteCycle = cycle;
    if (consecutive) return;

    if ((data & 0x80) !== 0) {
      this.shift = 0; this.shiftCount = 0;
      this.control |= 0x0C;
      this.apply();
      return;
    }
    this.shift |= (data & 0x01) << this.shiftCount;
    this.shiftCount++;
    if (this.shiftCount < 5) return;
    const value = this.shift & 0x1F;
    switch ((addr >> 13) & 0x03) {
      case 0: this.control = value; break;
      case 1: this.chr0 = value; break;
      case 2: this.chr1 = value; break;
      default: this.prg = value; break;
    }
    this.shift = 0; this.shiftCount = 0;
    this.apply();
  }

  chr4kMode() { return (this.control & 0x10) !== 0; }
  // The register whose upper bits reach the PRG/RAM address lines right now
  extraBitsReg() { return this.chr4kMode() && this.chrA12 ? this.chr1 : this.chr0; }

  // Every PPU-side read tells the chip where A12 sits; when that flips the selected CHR
  // register, the PRG RAM enable / PRG A18 / RAM bank outputs follow immediately.
  noteA12(a12) {
    if (a12 === this.chrA12) return;
    this.chrA12 = a12;
    if (this.chr4kMode() && ((this.chr0 ^ this.chr1) & 0x1C) !== 0) this.apply();
  }
  chrRead(addr) { this.noteA12((addr & 0x1000) !== 0); return this.chrLookup(addr); }
  ntRead(addr, ciram) { this.noteA12(false); return ciram[this.ntIndex(addr)]; }
  has512kPrg() { return this.prgRom.length >= 524288; }

  apply() {
    switch (this.control & 0x03) {
      case 0: this.setMirroring(SINGLE_SCREEN_LOW); break;
      case 1: this.setMirroring(SINGLE_SCREEN_HIGH); break;
      case 2: this.setMirroring(VERTICAL); break;
      default: this.setMirroring(HORIZONTAL); break;
    }

    const extra = this.extraBitsReg();
    const prgBase16 = this.has512kPrg() && (extra & 0x10) !== 0 ? 16 : 0;
    const ramBanks = (this.prgRam.length / 8192) | 0;
    if (ramBanks >= 4) this.prgRamOffset = ((extra >> 2) & 0x03) * 8192;
    else if (ramBanks === 2) this.prgRamOffset = ((extra >> 3) & 0x01) * 8192;
    else this.prgRamOffset = 0;

    const ramDisabledByChr = this.chrIsRam && !this.has512kPrg() && ramBanks === 1 && (extra & 0x10) !== 0; // SNROM
    const ramDisabledByPrg = !this.mmc1a && (this.prg & 0x10) !== 0;
    this.prgRamEnabled = !ramDisabledByChr && !ramDisabledByPrg;
    this.prgRamWritable = true;

    const bank = this.prg & 0x0F;
    switch ((this.control >> 2) & 0x03) {
      case 0: case 1: {
        const b = (bank & 0x0E) | prgBase16;
        this.setPrg16k(0, b);
        this.setPrg16k(1, b + 1);
        break;
      }
      case 2:
        this.setPrg16k(0, prgBase16);
        this.setPrg16k(1, prgBase16 | bank);
        break;
      default:
        this.setPrg16k(0, prgBase16 | bank);
        this.setPrg16k(1, prgBase16 | 0x0F);
        break;
    }

    if (this.chr4kMode()) {
      this.setChr4k(0, this.chr0);
      this.setChr4k(1, this.chr1);
    } else {
      this.setChr8k(this.chr0 >> 1);
    }
  }
}

// Mapper 105: NES-EVENT (Nintendo World Championships 1990), an MMC1 whose CHR register drives a
// PRG latch and a 30-bit cycle counter.
class MapperEvent extends MapperMMC1 {
  constructor() {
    super(false);
    this.dipSwitches = 4;
    this.initState = 0; // 0 = waiting for bit 4 set, 1 = waiting for it cleared, 2 = running
    this.irqCounter = 0;
    this.eventIrqPending = false;
  }
  stateFields() { return super.stateFields().concat(["initState", "irqCounter", "eventIrqPending"]); }
  name() { return "NES-EVENT (MMC1 + timer)"; }

  reset() {
    this.initState = 0; this.irqCounter = 0; this.eventIrqPending = false;
    super.reset();
    this.applyEvent();
    if (this.cpu !== null) this.cpu.clearMapperIRQ();
  }

  writeRegister(addr, data) {
    super.writeRegister(addr, data);
    const r = this.chr0;
    if (this.initState === 0 && (r & 0x10) !== 0) this.initState = 1;
    else if (this.initState === 1 && (r & 0x10) === 0) this.initState = 2;
    if ((r & 0x10) !== 0) { this.irqCounter = 0; this.eventIrqPending = false; if (this.cpu !== null) this.cpu.clearMapperIRQ(); }
    this.applyEvent();
  }

  applyEvent() {
    const r = this.chr0;
    this.setChr8k(0);
    if (this.initState !== 2) { this.setPrg32k(0); return; }
    if ((r & 0x08) === 0) {
      this.setPrg32k((r >> 1) & 0x03);
    } else {
      const bank = this.prg & 0x07;
      switch ((this.control >> 2) & 0x03) {
        case 0: case 1: this.setPrg16k(0, 8 | (bank & 0x06)); this.setPrg16k(1, 8 | (bank & 0x06) | 1); break;
        case 2: this.setPrg16k(0, 8); this.setPrg16k(1, 8 | bank); break;
        default: this.setPrg16k(0, 8 | bank); this.setPrg16k(1, 8 | 7); break;
      }
    }
  }

  cpuClock() {
    if ((this.chr0 & 0x10) !== 0) return;
    this.irqCounter++;
    if (!this.eventIrqPending && this.irqCounter >= (this.dipSwitches | 0x10) * 33554432) {
      this.eventIrqPending = true;
      if (this.cpu !== null) this.cpu.raiseMapperIRQ();
    }
  }

  loadState(s) {
    super.loadState(s);
    this.applyEvent();
    if (this.cpu !== null) { if (this.eventIrqPending) this.cpu.raiseMapperIRQ(); else this.cpu.clearMapperIRQ(); }
  }
}

// ---------------------------------------------------------------------------------------------
// Mapper 9 (MMC2, PNROM: Punch-Out!!) and mapper 10 (MMC4, FJROM/FKROM): two 4KB CHR windows,
// each with $FD/$FE bank registers chosen by a latch the PPU flips when it fetches tile $FD/$FE
// from that window, taking effect after the triggering fetch.
// ---------------------------------------------------------------------------------------------
class MapperMMC2 extends Mapper {
  constructor(mmc4) {
    super();
    this.mmc4 = mmc4;
    this.prgReg = 0;
    this.chrFD0 = 0; this.chrFE0 = 0; this.chrFD1 = 0; this.chrFE1 = 0;
    this.latch0FE = false; this.latch1FE = false;
    this.mirrorReg = 0;
  }
  stateFields() { return ["prgReg", "chrFD0", "chrFE0", "chrFD1", "chrFE1", "latch0FE", "latch1FE", "mirrorReg"]; }
  name() { return this.mmc4 ? "FxROM (MMC4)" : "PxROM (MMC2)"; }

  reset() {
    this.prgReg = 0; this.chrFD0 = this.chrFE0 = this.chrFD1 = this.chrFE1 = 0;
    this.latch0FE = this.latch1FE = false;
    this.mirrorReg = 0;
    this.apply();
  }

  apply() {
    if (this.mmc4) {
      this.setPrg16k(0, this.prgReg & 0x0F);
      this.setPrg16k(1, -1);
    } else {
      this.setPrg8k(0, this.prgReg & 0x0F);
      this.setPrg8k(1, -3);
      this.setPrg8k(2, -2);
      this.setPrg8k(3, -1);
    }
    this.setChr4k(0, this.latch0FE ? this.chrFE0 : this.chrFD0);
    this.setChr4k(1, this.latch1FE ? this.chrFE1 : this.chrFD1);
    this.setMirroring((this.mirrorReg & 0x01) !== 0 ? HORIZONTAL : VERTICAL);
  }

  writeRegister(addr, data) {
    switch (addr & 0xF000) {
      case 0xA000: this.prgReg = data; break;
      case 0xB000: this.chrFD0 = data & 0x1F; break;
      case 0xC000: this.chrFE0 = data & 0x1F; break;
      case 0xD000: this.chrFD1 = data & 0x1F; break;
      case 0xE000: this.chrFE1 = data & 0x1F; break;
      case 0xF000: this.mirrorReg = data; break;
      default: return; // $8000-$9FFF: nothing on either chip
    }
    this.apply();
  }

  chrRead(addr) {
    const value = this.chrLookup(addr);
    let changed = false;
    if (addr < 0x1000) {
      if (this.mmc4 ? (addr >= 0x0FD8 && addr <= 0x0FDF) : addr === 0x0FD8) { changed = this.latch0FE; this.latch0FE = false; }
      else if (this.mmc4 ? (addr >= 0x0FE8 && addr <= 0x0FEF) : addr === 0x0FE8) { changed = !this.latch0FE; this.latch0FE = true; }
    } else {
      if (addr >= 0x1FD8 && addr <= 0x1FDF) { changed = this.latch1FE; this.latch1FE = false; }
      else if (addr >= 0x1FE8 && addr <= 0x1FEF) { changed = !this.latch1FE; this.latch1FE = true; }
    }
    if (changed) this.apply();
    return value;
  }
}

// ---------------------------------------------------------------------------------------------
// Mapper 4: Nintendo MMC3 (TxROM) and the relatives sharing its register file: submapper 1 = MMC6
// (HKROM), submapper 4 = MMC3A, mapper 118 = TxSROM (CHR bank bit 7 drives CIRAM A10), mapper
// 119 = TQROM (CHR bank bit 6 selects 8KB CHR RAM), mapper 206 = Namco 108 on DxROM.
// ---------------------------------------------------------------------------------------------
const MMC3_A12_LOW_M2_CYCLES = 3;

class MapperMMC3 extends Mapper {
  constructor(id) {
    super();
    this.id = id;
    this.mmc6 = false; this.revA = false;

    this.bankSelect = 0;
    this.bankRegs = [0, 0, 0, 0, 0, 0, 0, 0]; // R0-R7, raw values as last written
    this.mirrorReg = 0;
    this.ramProtect = 0; // $A001 as written
    this.irqLatch = 0;
    this.irqCounter = 0;
    this.irqReloadFlag = false;
    this.irqEnabled = false;
    // Real MMC3 PRG RAM is enabled at power-on until $A001 says otherwise
    this.ramProtectNeverWritten = true;

    // TQROM: which 1KB CHR slots currently point at the on-board CHR RAM
    this.chrSlotRam = [false, false, false, false, false, false, false, false];
    this.tqChrRam = new Uint8Array(0);

    // The counter clocks on a PPU A12 rise only after A12 has been low across this many
    // consecutive M2 (CPU cycle) edges; shorter low stretches are filtered out.
    this.a12High = false;
    this.a12LowM2 = MMC3_A12_LOW_M2_CYCLES;
  }
  stateFields() {
    return ["bankSelect", "mirrorReg", "ramProtect", "ramProtectNeverWritten", "irqLatch", "irqCounter", "irqReloadFlag", "irqEnabled",
      "a12High", "a12LowM2"];
  }

  init(cart) {
    super.init(cart);
    this.mmc6 = this.id === 4 && this.submapper === 1;
    // MMC3A and the MMC6 share the "old" IRQ behavior
    this.revA = this.id === 4 && (this.submapper === 4 || this.mmc6);
    if (this.id === 119) this.tqChrRam = new Uint8Array(8192);
  }

  name() {
    switch (this.id) {
      case 118: return "TxSROM (MMC3, CHR-controlled mirroring)";
      case 119: return "TQROM (MMC3, CHR ROM + RAM)";
      case 206: return "DxROM (Namco 108)";
      default:
        if (this.mmc6) return "HKROM (MMC6)";
        if (this.revA) return "TxROM (MMC3A)";
        if (this.cart.fourScreen) return "TVROM/TR1ROM (MMC3, four-screen)";
        return this.prgRam.length > 0 ? "TKROM/TSROM (MMC3)" : "TLROM/TGROM (MMC3)";
    }
  }

  reset() {
    this.bankSelect = 0;
    this.bankRegs.fill(0);
    this.mirrorReg = 0;
    this.ramProtect = 0;
    this.irqLatch = 0; this.irqCounter = 0; this.irqReloadFlag = false; this.irqEnabled = false;
    this.a12High = false; this.a12LowM2 = MMC3_A12_LOW_M2_CYCLES;
    this.ramProtectNeverWritten = true;
    if (this.tqChrRam.length > 0) this.tqChrRam.fill(0);
    this.prgRamEnabled = true;
    this.prgRamWritable = true;
    this.apply();
  }

  apply() {
    const id = this.id, bankRegs = this.bankRegs;
    // PRG: $A000-$BFFF is always R7; one of $8000/$C000 is R6 and the other is fixed
    // to the second-to-last bank (bankSelect bit 6); $E000-$FFFF is always the last bank.
    const swap = id !== 206 && (this.bankSelect & 0x40) !== 0;
    const r6 = bankRegs[6] & 0x3F, r7 = bankRegs[7] & 0x3F;
    this.setPrg8k(swap ? 2 : 0, r6);
    this.setPrg8k(1, r7);
    this.setPrg8k(swap ? 0 : 2, -2);
    this.setPrg8k(3, -1);

    // CHR: two 2KB windows (R0, R1) and four 1KB windows (R2-R5); bankSelect bit 7
    // swaps which half of $0000-$1FFF gets which.
    const invert = id !== 206 && (this.bankSelect & 0x80) !== 0;
    for (let slot = 0; slot < 8; slot++) {
      const seg = invert ? slot ^ 4 : slot;
      let bank;
      switch (seg) {
        case 0: bank = bankRegs[0] & 0xFE; break;
        case 1: bank = (bankRegs[0] & 0xFE) | 1; break;
        case 2: bank = bankRegs[1] & 0xFE; break;
        case 3: bank = (bankRegs[1] & 0xFE) | 1; break;
        default: bank = bankRegs[seg - 2]; break;
      }
      if (id === 119) {
        this.chrSlotRam[slot] = (bank & 0x40) !== 0;
        if (this.chrSlotRam[slot]) this.chrOffset[slot] = (bank & 0x07) * 1024;
        else this.setChr1k(slot, bank & 0x3F);
      } else {
        this.setChr1k(slot, bank);
      }
    }

    // Nametables
    if (id === 118) {
      // CIRAM A10 comes from bit 7 of whichever CHR register serves the $0000-$0FFF
      // half in the current layout, so each logical nametable follows "its" register.
      const nt = this.ntPage;
      if (!invert) {
        nt[0] = nt[1] = (bankRegs[0] >> 7) & 1;
        nt[2] = nt[3] = (bankRegs[1] >> 7) & 1;
      } else {
        for (let i = 0; i < 4; i++) nt[i] = (bankRegs[2 + i] >> 7) & 1;
      }
    } else if (this.cart.fourScreen || id === 206) {
      this.setMirroring(this.cart.headerMirroring());
    } else {
      this.setMirroring((this.mirrorReg & 0x01) !== 0 ? HORIZONTAL : VERTICAL);
    }

    // PRG RAM
    if (!this.mmc6) {
      this.prgRamEnabled = (this.ramProtect & 0x80) !== 0 || this.ramProtectNeverWritten;
      this.prgRamWritable = (this.ramProtect & 0x40) === 0;
    }
  }

  writeRegister(addr, data) {
    if (this.id === 206) {
      if (addr >= 0xA000) return; // Namco 108 decodes only $8000-$9FFF
      if ((addr & 1) === 0) this.bankSelect = data & 0x07; else this.bankRegs[this.bankSelect & 0x07] = data;
      this.apply();
      return;
    }
    switch (addr & 0xE001) {
      case 0x8000: this.bankSelect = data; break;
      case 0x8001: this.bankRegs[this.bankSelect & 0x07] = data; break;
      case 0xA000: this.mirrorReg = data; break;
      case 0xA001:
        if (this.mmc6 && (this.bankSelect & 0x20) === 0) return; // MMC6: ignored while RAM is disabled
        this.ramProtect = data; this.ramProtectNeverWritten = false; break;
      case 0xC000: this.irqLatch = data; break;
      case 0xC001: this.irqReloadFlag = true; break;
      case 0xE000:
        this.irqEnabled = false;
        if (this.cpu !== null) this.cpu.clearMapperIRQ(); // writing here also acknowledges any pending IRQ
        break;
      case 0xE001: this.irqEnabled = true; break;
    }
    this.apply();
  }

  // ---- PRG RAM: standard 8KB, or MMC6's 1KB with per-half read/write enables ----
  cpuRead(addr) {
    if (addr >= 0x8000) return this.prgRom[this.prgOffset[(addr >> 13) & 3] + (addr & 0x1FFF)];
    if (addr < 0x6000) return -1;
    if (!this.mmc6) return super.cpuRead(addr);
    if (addr < 0x7000 || (this.bankSelect & 0x20) === 0 || this.prgRam.length === 0) return -1;
    const upperHalf = (addr & 0x200) !== 0;
    const readLo = (this.ramProtect & 0x20) !== 0, readHi = (this.ramProtect & 0x80) !== 0;
    const thisHalf = upperHalf ? readHi : readLo;
    if (!thisHalf) return (readLo || readHi) ? 0 : -1;
    return this.prgRam[(addr & 0x3FF) % this.prgRam.length];
  }
  writePrgRam(addr, data) {
    if (!this.mmc6) { super.writePrgRam(addr, data); return; }
    if (addr < 0x7000 || (this.bankSelect & 0x20) === 0 || this.prgRam.length === 0) return;
    const upperHalf = (addr & 0x200) !== 0;
    const writeOk = upperHalf ? (this.ramProtect & 0x40) !== 0 : (this.ramProtect & 0x10) !== 0;
    if (writeOk) this.prgRam[(addr & 0x3FF) % this.prgRam.length] = data;
  }

  // ---- TQROM CHR ROM/RAM split ----
  chrLookup(addr) {
    const slot = (addr >> 10) & 7;
    if (this.id === 119 && this.chrSlotRam[slot]) return this.tqChrRam[this.chrOffset[slot] + (addr & 0x3FF)];
    return this.chrMem[this.chrOffset[slot] + (addr & 0x3FF)];
  }
  chrWrite(addr, data) {
    const slot = (addr >> 10) & 7;
    if (this.id === 119) {
      if (this.chrSlotRam[slot]) this.tqChrRam[this.chrOffset[slot] + (addr & 0x3FF)] = data;
      return;
    }
    super.chrWrite(addr, data);
  }

  // ---- scanline counter ----
  cpuClock() {
    if (!this.a12High && this.a12LowM2 < MMC3_A12_LOW_M2_CYCLES) this.a12LowM2++;
  }

  usesPpuA12() { return true; }
  ppuA12(high) {
    if (high === this.a12High) return;
    this.a12High = high;
    if (!high) { this.a12LowM2 = 0; return; }
    if (this.a12LowM2 >= MMC3_A12_LOW_M2_CYCLES) this.clockIrqCounter();
  }

  clockIrqCounter() {
    if (this.id === 206) return;
    const before = this.irqCounter;
    const forcedReload = this.irqReloadFlag;
    if (this.irqCounter === 0 || this.irqReloadFlag) {
      this.irqCounter = this.irqLatch;
      this.irqReloadFlag = false;
    } else {
      this.irqCounter--;
    }
    // MMC3B/C: IRQ whenever the counter is zero after a clock (a latch of 0 fires every scanline).
    // MMC3A/MMC6: only when it actually counted down to 0 or a $C001 reload loaded a 0.
    const fire = this.revA ? ((before > 0 || forcedReload) && this.irqCounter === 0) : this.irqCounter === 0;
    if (fire && this.irqEnabled && this.cpu !== null) this.cpu.raiseMapperIRQ();
  }

  saveState() {
    const s = super.saveState();
    s.bankRegs = this.bankRegs.slice();
    s.chrSlotRam = this.chrSlotRam.slice();
    s.tqChrRam = this.tqChrRam.length > 0 ? this.tqChrRam.slice() : null;
    return s;
  }
  loadState(s) {
    super.loadState(s);
    for (let i = 0; i < 8; i++) this.bankRegs[i] = s.bankRegs[i];
    for (let i = 0; i < 8; i++) this.chrSlotRam[i] = s.chrSlotRam[i];
    if (s.tqChrRam !== null) this.tqChrRam.set(s.tqChrRam);
  }
}

// ---------------------------------------------------------------------------------------------
// Mapper 5: Nintendo MMC5 (ExROM family: EKROM/ELROM/ETROM/EWROM - Castlevania III, Just Breed...):
// PRG in 8/16/32KB modes with PRG RAM mappable anywhere in $6000-$DFFF, CHR in 1/2/4/8KB modes
// with an "A" set ($5120-$5127) for sprite fetches and a "B" set ($5128-$512B) for background in
// 8x16 mode, 1KB ExRAM as nametable / per-tile extended attributes / CPU RAM, a fill-mode
// nametable, vertical split screen, an 8x8 multiplier and two pulses plus PCM audio. Its scanline
// counter is driven purely from PPU bus reads like the real chip: a scanline starts on the three
// consecutive reads of one nametable address at the end of every rendered line, and "in frame"
// times out after 3 CPU cycles without a PPU read.
// ---------------------------------------------------------------------------------------------
const MMC5_LENGTH_TABLE = [10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14, 12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30];
const MMC5_DUTY = [[0, 1, 0, 0, 0, 0, 0, 0], [0, 1, 1, 0, 0, 0, 0, 0], [0, 1, 1, 1, 1, 0, 0, 0], [1, 0, 0, 1, 1, 1, 1, 1]];
const MMC5_PULSE_FIELDS = ["duty", "volume", "lengthCounter", "period", "timer", "seq", "halt", "constant", "enabled", "envStart", "envDivider", "envDecay"];

// The MMC5 mixer's two curves, precomputed for every pulse sum (0-30) and PCM level (0-255).
const MMC5_PULSE_MIX = new Float64Array(31);
for (let p = 1; p < 31; p++) MMC5_PULSE_MIX[p] = 95.88 / ((8128.0 / p) + 100.0);
const MMC5_PCM_MIX = new Float64Array(256);
for (let v = 1; v < 256; v++) MMC5_PCM_MIX[v] = 159.79 / (1.0 / ((v / 2.0) / 22638.0) + 100.0);

// A 2A03 pulse channel minus the sweep unit (so no muting of periods below 8)
class Mmc5Pulse {
  constructor() { this.reset(); }
  reset() {
    this.duty = this.volume = this.lengthCounter = this.period = this.timer = this.seq = 0;
    this.halt = this.constant = this.enabled = this.envStart = false;
    this.envDivider = this.envDecay = 0;
  }
  write(reg, v) {
    switch (reg) {
      case 0: this.duty = v >> 6; this.halt = (v & 0x20) !== 0; this.constant = (v & 0x10) !== 0; this.volume = v & 0x0F; break;
      case 1: break; // no sweep unit
      case 2: this.period = (this.period & 0x700) | v; break;
      default:
        this.period = (this.period & 0xFF) | ((v & 0x07) << 8);
        if (this.enabled) this.lengthCounter = MMC5_LENGTH_TABLE[v >> 3];
        this.seq = 0;
        this.envStart = true;
        break;
    }
  }
  setEnabled(e) { this.enabled = e; if (!e) this.lengthCounter = 0; }
  clockTimer() {
    if (this.timer === 0) { this.timer = this.period; this.seq = (this.seq + 1) & 7; } else this.timer--;
  }
  clockFrame() {
    if (this.envStart) { this.envStart = false; this.envDecay = 15; this.envDivider = this.volume; }
    else if (this.envDivider === 0) { this.envDivider = this.volume; if (this.envDecay > 0) this.envDecay--; else if (this.halt) this.envDecay = 15; }
    else this.envDivider--;
    if (!this.halt && this.lengthCounter > 0) this.lengthCounter--;
  }
  output() {
    if (this.lengthCounter === 0 || MMC5_DUTY[this.duty][this.seq] === 0) return 0;
    return this.constant ? this.volume : this.envDecay;
  }
  save() { const s = {}; for (const f of MMC5_PULSE_FIELDS) s[f] = this[f]; return s; }
  load(s) { for (const f of MMC5_PULSE_FIELDS) this[f] = s[f]; }
}

class MapperMMC5 extends Mapper {
  constructor() {
    super();
    // $5100-$5107
    this.prgMode = 3; this.chrMode = 3; this.ramProtect1 = 0; this.ramProtect2 = 0;
    this.exRamMode = 0; this.ntMapping = 0; this.fillTile = 0; this.fillAttr = 0;
    // $5113-$5117
    this.ramBank = 0;
    this.prgBank = [0, 0, 0, 0xFF];
    // $5120-$512B, $5130 (bank values stored with the $5130 upper bits already applied)
    this.chrA = [0, 0, 0, 0, 0, 0, 0, 0];
    this.chrB = [0, 0, 0, 0];
    this.chrUpper = 0;
    this.lastChrWasA = true;
    this.chrSetA = true;
    // $5200-$5202
    this.splitCtrl = 0; this.splitScroll = 0; this.splitBank = 0;
    // $5203-$5204
    this.irqCompare = 0;
    this.irqEnabled = false; this.irqPending = false; this.inFrame = false; this.needInFrame = false;
    this.scanlineCounter = 0;
    this.ppuIdleCounter = 0;
    this.lastPpuAddr = -1;
    this.ntRepeatCount = 0;
    this.fetchCount = 0; // PPU reads since the last detected scanline start (4 per tile)
    // $5205-$5206
    this.mulA = 0; this.mulB = 0;
    // Snooped PPU registers
    this.ppuCtrl = 0; this.ppuMask = 0;
    // Extended-attribute / split working state
    this.exAttrTile = 0; this.exAttrChrBank = 0;
    this.splitInRegion = false;
    this.splitTile = 0;

    this.exRam = new Uint8Array(1024);

    // Resolved PRG map: slot 0 = $6000, 1..4 = $8000/$A000/$C000/$E000
    this.slotIsRam = [false, false, false, false, false];
    this.slotOpen = [false, false, false, false, false]; // RAM selected on a chip the board doesn't have
    this.slotOffset = [0, 0, 0, 0, 0];

    // Audio
    this.pulse1 = new Mmc5Pulse(); this.pulse2 = new Mmc5Pulse();
    this.pcmReadMode = false; this.pcmIrqEnabled = false; this.pcmIrqFlag = false;
    this.pcmOutput = 0;
    this.frameDivider = 0;
    this.oddCycle = false;
  }

  stateFields() {
    return ["prgMode", "chrMode", "ramProtect1", "ramProtect2", "exRamMode", "ntMapping", "fillTile", "fillAttr",
      "ramBank", "chrUpper", "lastChrWasA", "chrSetA", "splitCtrl", "splitScroll", "splitBank",
      "irqCompare", "irqEnabled", "irqPending", "inFrame", "needInFrame",
      "scanlineCounter", "ppuIdleCounter", "lastPpuAddr", "ntRepeatCount", "fetchCount",
      "mulA", "mulB", "ppuCtrl", "ppuMask", "exAttrTile", "exAttrChrBank", "splitInRegion", "splitTile",
      "pcmReadMode", "pcmIrqEnabled", "pcmIrqFlag", "pcmOutput", "frameDivider", "oddCycle"];
  }

  name() {
    const ram = this.prgRam.length;
    const board = ram === 0 ? "ELROM" : ram <= 8192 ? "EKROM" : ram <= 16384 ? "ETROM" : ram <= 32768 ? "EWROM" : "ExROM (64KB RAM)";
    return board + " (MMC5)";
  }

  reset() {
    this.prgMode = 3; this.chrMode = 3; this.ramProtect1 = 0; this.ramProtect2 = 0;
    this.exRamMode = 0; this.ntMapping = 0; this.fillTile = 0; this.fillAttr = 0;
    this.ramBank = 0;
    this.prgBank[0] = 0; this.prgBank[1] = 0; this.prgBank[2] = 0; this.prgBank[3] = 0xFF;
    this.chrA.fill(0);
    this.chrB.fill(0);
    this.chrUpper = 0; this.lastChrWasA = true; this.chrSetA = true;
    this.splitCtrl = 0; this.splitScroll = 0; this.splitBank = 0;
    this.irqCompare = 0; this.irqEnabled = false; this.irqPending = false; this.inFrame = false; this.needInFrame = false;
    this.scanlineCounter = 0; this.ppuIdleCounter = 0; this.lastPpuAddr = -1; this.ntRepeatCount = 0; this.fetchCount = 0;
    this.mulA = 0; this.mulB = 0;
    this.ppuCtrl = 0; this.ppuMask = 0;
    this.exAttrTile = 0; this.exAttrChrBank = 0; this.splitInRegion = false; this.splitTile = 0;
    this.exRam.fill(0);
    this.pulse1.reset(); this.pulse2.reset();
    this.pcmReadMode = false; this.pcmIrqEnabled = false; this.pcmIrqFlag = false; this.pcmOutput = 0;
    this.frameDivider = 0; this.oddCycle = false;
    this.applyPrg();
    this.applyChr();
    this.applyNt();
    if (this.cpu !== null) this.cpu.clearMapperIRQ();
  }

  // ---- PRG ----
  mapRom(slot, bank8k) {
    this.slotIsRam[slot] = false; this.slotOpen[slot] = false;
    this.slotOffset[slot] = wrap(bank8k, this.prgCount8k()) * 8192;
  }
  mapRam(slot, bankBits) {
    this.slotIsRam[slot] = true; this.slotOpen[slot] = false;
    const b = bankBits & 0x07;
    const chips8k = (this.prgRam.length / 8192) | 0;
    let index;
    switch (chips8k) {
      case 0: this.slotOpen[slot] = true; index = 0; break;
      case 1: if ((b & 0x04) !== 0) this.slotOpen[slot] = true; index = 0; break;         // one 8KB chip on /CE "0"
      case 2: index = (b >> 2) & 1; break;                                               // ETROM: two 8KB chips, bit 2 = chip select
      case 3: case 4: if ((b & 0x04) !== 0) this.slotOpen[slot] = true; index = b & 3; break; // EWROM: one 32KB chip on /CE "0"
      default: index = b; break;                                                         // 64KB: everything populated
    }
    this.slotOffset[slot] = (index * 8192) % Math.max(this.prgRam.length, 1);
  }
  mapSlot(slot, reg) {
    if ((reg & 0x80) !== 0) this.mapRom(slot, reg & 0x7F); else this.mapRam(slot, reg);
  }

  applyPrg() {
    const prgBank = this.prgBank;
    this.mapRam(0, this.ramBank);
    switch (this.prgMode) {
      case 0:
        for (let i = 0; i < 4; i++) this.mapRom(1 + i, (prgBank[3] & 0x7C) | i);
        break;
      case 1:
        this.mapSlot(1, prgBank[1] & ~1);
        this.mapSlot(2, (prgBank[1] & ~1) | 1);
        this.mapRom(3, (prgBank[3] & 0x7E));
        this.mapRom(4, (prgBank[3] & 0x7E) | 1);
        break;
      case 2:
        this.mapSlot(1, prgBank[1] & ~1);
        this.mapSlot(2, (prgBank[1] & ~1) | 1);
        this.mapSlot(3, prgBank[2]);
        this.mapRom(4, prgBank[3] & 0x7F);
        break;
      default:
        this.mapSlot(1, prgBank[0]);
        this.mapSlot(2, prgBank[1]);
        this.mapSlot(3, prgBank[2]);
        this.mapRom(4, prgBank[3] & 0x7F);
        break;
    }
    for (let i = 0; i < 4; i++) this.prgOffset[i] = this.slotIsRam[1 + i] ? 0 : this.slotOffset[1 + i];
  }

  ramWritable() { return this.ramProtect1 === 2 && this.ramProtect2 === 1; }

  readSlot(slot, addr) {
    if (this.slotIsRam[slot]) return this.slotOpen[slot] ? -1 : this.prgRam[this.slotOffset[slot] + (addr & 0x1FFF)];
    return this.prgRom[this.slotOffset[slot] + (addr & 0x1FFF)];
  }

  cpuRead(addr) {
    if (addr >= 0x6000) {
      const slot = addr < 0x8000 ? 0 : 1 + ((addr - 0x8000) >> 13);
      const v = this.readSlot(slot, addr);
      // A fetch of the NMI vector ($FFFA/$FFFB) tells the chip the frame is over: it drops
      // "in frame", resets the scanline counter and acknowledges the scanline IRQ.
      if (addr === 0xFFFA || addr === 0xFFFB) {
        this.inFrame = false; this.needInFrame = false;
        this.scanlineCounter = 0;
        this.irqPending = false;
        this.ppuIdleCounter = 0; this.lastPpuAddr = -1; this.ntRepeatCount = 0;
        this.updateIrq();
        this.updateChrSet();
      }
      // PCM read mode: every CPU read of $8000-$BFFF is also a sample. A sample of 0
      // is dropped and raises the PCM IRQ flag instead.
      if (this.pcmReadMode && addr >= 0x8000 && addr <= 0xBFFF && v >= 0) {
        if (v === 0) { this.pcmIrqFlag = true; this.updateIrq(); } else this.pcmOutput = v;
      }
      return v;
    }
    if (addr >= 0x5C00) return this.exRamMode >= 2 ? this.exRam[addr & 0x3FF] : -1;
    switch (addr) {
      case 0x5010: {
        const v = (this.pcmIrqFlag ? 0x80 : 0) | (this.pcmReadMode ? 0x01 : 0);
        this.pcmIrqFlag = false;
        this.updateIrq();
        return v;
      }
      case 0x5015: return (this.pulse1.lengthCounter > 0 ? 1 : 0) | (this.pulse2.lengthCounter > 0 ? 2 : 0);
      case 0x5204: {
        const v = (this.irqPending ? 0x80 : 0) | (this.inFrame ? 0x40 : 0);
        this.irqPending = false;
        this.updateIrq();
        return v;
      }
      case 0x5205: return (this.mulA * this.mulB) & 0xFF;
      case 0x5206: return ((this.mulA * this.mulB) >> 8) & 0xFF;
      default: return -1;
    }
  }

  cpuPeek(addr) {
    if (addr >= 0x6000) return this.readSlot(addr < 0x8000 ? 0 : 1 + ((addr - 0x8000) >> 13), addr);
    if (addr >= 0x5C00) return this.exRamMode >= 2 ? this.exRam[addr & 0x3FF] : -1;
    switch (addr) {
      case 0x5010: return (this.pcmIrqFlag ? 0x80 : 0) | (this.pcmReadMode ? 0x01 : 0);
      case 0x5015: return (this.pulse1.lengthCounter > 0 ? 1 : 0) | (this.pulse2.lengthCounter > 0 ? 2 : 0);
      case 0x5204: return (this.irqPending ? 0x80 : 0) | (this.inFrame ? 0x40 : 0);
      case 0x5205: return (this.mulA * this.mulB) & 0xFF;
      case 0x5206: return ((this.mulA * this.mulB) >> 8) & 0xFF;
      default: return -1;
    }
  }

  cpuWrite(addr, data) {
    if (addr >= 0x6000) {
      const slot = addr < 0x8000 ? 0 : 1 + ((addr - 0x8000) >> 13);
      if (this.slotIsRam[slot] && !this.slotOpen[slot] && this.ramWritable()) this.prgRam[this.slotOffset[slot] + (addr & 0x1FFF)] = data;
      return;
    }
    if (addr >= 0x5C00) {
      if (this.exRamMode === 3) return;                          // read-only in mode 3
      if (this.exRamMode <= 1 && !this.inFrame) data = 0;        // nametable modes: CPU may only write while rendering
      this.exRam[addr & 0x3FF] = data;
      return;
    }
    if (addr >= 0x5000 && addr <= 0x5007) {
      (addr < 0x5004 ? this.pulse1 : this.pulse2).write(addr & 3, data);
      return;
    }
    if (addr >= 0x5120 && addr <= 0x5127) {
      this.chrA[addr - 0x5120] = data | (this.chrUpper << 8);
      this.lastChrWasA = true;
      this.updateChrSet();
      this.applyChr();
      return;
    }
    if (addr >= 0x5128 && addr <= 0x512B) {
      this.chrB[addr - 0x5128] = data | (this.chrUpper << 8);
      this.lastChrWasA = false;
      this.updateChrSet();
      this.applyChr();
      return;
    }
    switch (addr) {
      case 0x5010:
        this.pcmReadMode = (data & 0x01) !== 0;
        this.pcmIrqEnabled = (data & 0x80) !== 0;
        this.updateIrq();
        break;
      case 0x5011:
        if (!this.pcmReadMode) {
          if (data === 0) { this.pcmIrqFlag = true; this.updateIrq(); } else this.pcmOutput = data;
        }
        break;
      case 0x5015:
        this.pulse1.setEnabled((data & 0x01) !== 0);
        this.pulse2.setEnabled((data & 0x02) !== 0);
        break;
      case 0x5100: this.prgMode = data & 0x03; this.applyPrg(); break;
      case 0x5101: this.chrMode = data & 0x03; this.applyChr(); break;
      case 0x5102: this.ramProtect1 = data & 0x03; break;
      case 0x5103: this.ramProtect2 = data & 0x03; break;
      case 0x5104: this.exRamMode = data & 0x03; break;
      case 0x5105: this.ntMapping = data; this.applyNt(); break;
      case 0x5106: this.fillTile = data; break;
      case 0x5107: this.fillAttr = data & 0x03; break;
      case 0x5113: this.ramBank = data & 0x07; this.applyPrg(); break;
      case 0x5114: case 0x5115: case 0x5116: case 0x5117:
        this.prgBank[addr - 0x5114] = data; this.applyPrg(); break;
      case 0x5130: this.chrUpper = data & 0x03; break;
      case 0x5200: this.splitCtrl = data; break;
      case 0x5201: this.splitScroll = data; break;
      case 0x5202: this.splitBank = data; break;
      case 0x5203: this.irqCompare = data; break;
      case 0x5204: this.irqEnabled = (data & 0x80) !== 0; this.updateIrq(); break;
      case 0x5205: this.mulA = data; break;
      case 0x5206: this.mulB = data; break;
      default: break;
    }
  }

  cpuBusSnoop(addr, data) {
    switch (addr & 0x2007) {
      case 0x2000:
        this.ppuCtrl = data;
        this.updateChrSet();
        break;
      case 0x2001:
        this.ppuMask = data;
        if ((data & 0x18) === 0) { // rendering off: the PPU stops fetching, so the frame is over
          this.inFrame = false;
          this.needInFrame = false;
          this.updateChrSet();
        }
        break;
      default: break;
    }
  }

  cpuClock() {
    if (this.ppuIdleCounter > 0) {
      if (--this.ppuIdleCounter === 0) {
        this.inFrame = false;
        this.needInFrame = false;
        this.updateChrSet();
      }
    }
    // Audio: pulse timers run at the APU rate (every other CPU cycle); envelopes and
    // length counters tick from the MMC5's own ~240Hz divider.
    this.oddCycle = !this.oddCycle;
    if (this.oddCycle) { this.pulse1.clockTimer(); this.pulse2.clockTimer(); }
    if (++this.frameDivider >= 7457) {
      this.frameDivider = 0;
      this.pulse1.clockFrame(); this.pulse2.clockFrame();
    }
  }

  updateIrq() {
    if (this.cpu === null) return;
    const line = (this.irqPending && this.irqEnabled) || (this.pcmIrqFlag && this.pcmIrqEnabled);
    if (line) this.cpu.raiseMapperIRQ(); else this.cpu.clearMapperIRQ();
  }

  // ---- CHR ----
  inSpriteFetchWindow() {
    const tile = this.fetchCount >> 2;
    return tile >= 32 && tile < 40;
  }
  updateChrSet() {
    const large = (this.ppuCtrl & 0x20) !== 0;
    const a = (!large || !this.inFrame) ? this.lastChrWasA : this.inSpriteFetchWindow();
    if (a !== this.chrSetA) { this.chrSetA = a; this.applyChr(); }
  }
  applyChr() {
    const chrA = this.chrA, chrB = this.chrB;
    if (this.chrSetA) {
      switch (this.chrMode) {
        case 0: this.setChr8k(chrA[7]); break;
        case 1: this.setChr4k(0, chrA[3]); this.setChr4k(1, chrA[7]); break;
        case 2: this.setChr2k(0, chrA[1]); this.setChr2k(1, chrA[3]); this.setChr2k(2, chrA[5]); this.setChr2k(3, chrA[7]); break;
        default: for (let i = 0; i < 8; i++) this.setChr1k(i, chrA[i]); break;
      }
    } else {
      switch (this.chrMode) {
        case 0: this.setChr8k(chrB[3]); break;
        case 1: this.setChr4k(0, chrB[3]); this.setChr4k(1, chrB[3]); break;
        case 2: this.setChr2k(0, chrB[1]); this.setChr2k(1, chrB[3]); this.setChr2k(2, chrB[1]); this.setChr2k(3, chrB[3]); break;
        default: for (let i = 0; i < 4; i++) { this.setChr1k(i, chrB[i]); this.setChr1k(i + 4, chrB[i]); } break;
      }
    }
  }

  // ---- nametables ----
  applyNt() {
    for (let i = 0; i < 4; i++) this.ntPage[i] = (this.ntMapping >> (i * 2)) & 3;
  }
  ntSelect(addr) { return (this.ntMapping >> (((addr >> 10) & 3) * 2)) & 3; }
  ntLookup(addr, ciram) {
    switch (this.ntSelect(addr)) {
      case 0: return ciram[addr & 0x3FF];
      case 1: return ciram[0x400 | (addr & 0x3FF)];
      case 2: return this.exRamMode <= 1 ? this.exRam[addr & 0x3FF] : 0;
      default: return (addr & 0x3FF) >= 0x3C0 ? (this.fillAttr & 3) * 0x55 : this.fillTile;
    }
  }
  ntWrite(addr, data, ciram) {
    switch (this.ntSelect(addr)) {
      case 0: ciram[addr & 0x3FF] = data; break;
      case 1: ciram[0x400 | (addr & 0x3FF)] = data; break;
      case 2: if (this.exRamMode <= 1) this.exRam[addr & 0x3FF] = data; break;
      default: break; // fill mode: nothing to write to
    }
  }
  ntPeek(addr, ciram) { return this.ntLookup(addr, ciram); }
  chrPeek(addr) { return this.chrLookup(addr); }

  // ---- the PPU bus watcher ----
  chrRead(addr) { return this.ppuFetch(addr, null); }
  ntRead(addr, ciram) { return this.ppuFetch(addr, ciram); }

  ppuFetch(addr, ciram) {
    const ntRegion = addr >= 0x2000;
    const ntTileFetch = ntRegion && (addr & 0x3FF) < 0x3C0;

    // A nametable tile fetch is where the chip latches "in frame" after a detected scanline
    // start, and re-evaluates which CHR set the next pattern fetches use.
    if (ntTileFetch) {
      if (!this.inFrame && this.needInFrame) { this.needInFrame = false; this.inFrame = true; }
      this.splitInRegion = false;
    }

    // Scanline start: the third consecutive read of one nametable address
    if (ntRegion) {
      if (addr === this.lastPpuAddr) this.ntRepeatCount++; else this.ntRepeatCount = 0;
      if (this.ntRepeatCount >= 2) {
        if (!this.inFrame && !this.needInFrame) {
          this.needInFrame = true;
          this.scanlineCounter = 0;
        } else {
          this.scanlineCounter++;
          if (this.scanlineCounter === this.irqCompare) { this.irqPending = true; this.updateIrq(); }
        }
        this.fetchCount = 0;
      }
    } else {
      this.ntRepeatCount = 0;
    }
    this.lastPpuAddr = addr;
    this.ppuIdleCounter = 3;

    const phase = this.fetchCount & 3;   // 0 = nametable, 1 = attribute, 2 = pattern low, 3 = pattern high
    const tile = this.fetchCount >> 2;   // 0-31 background, 32-39 sprites, 40-41 next line's prefetch
    this.fetchCount++;
    this.updateChrSet();

    if (this.inFrame && this.exRamMode <= 1) {
      const bgTile = tile < 32 || tile >= 40;

      if ((this.splitCtrl & 0x80) !== 0) {
        const scrollY = (this.splitScroll + this.scanlineCounter) % 240;
        if (ntRegion) {
          if (ntTileFetch && phase === 0) {
            // Screen column of this fetch: the two tiles fetched at the end of the previous
            // line are columns 0-1, so the dot-1 fetch is column 2.
            const column = (tile + 2) % 42;
            const rightSide = (this.splitCtrl & 0x40) !== 0;
            const delimiter = this.splitCtrl & 0x1F;
            if (column <= 32 && (rightSide ? column >= delimiter : column < delimiter)) {
              this.splitInRegion = true;
              this.splitTile = ((scrollY & 0xF8) << 2) | column;
              return this.exRam[this.splitTile];
            }
            this.splitInRegion = false;
          } else if (this.splitInRegion && phase === 1) {
            return this.exRam[0x3C0 | ((this.splitTile & 0x380) >> 4) | ((this.splitTile & 0x1F) >> 2)];
          }
        } else if (this.splitInRegion) {
          const bank = wrap(this.splitBank, Math.max((this.chrMem.length / 4096) | 0, 1));
          return this.chrMem[bank * 4096 + (((addr & ~0x07) | (scrollY & 0x07)) & 0xFFF)];
        }
      }

      if (this.exRamMode === 1 && bgTile) {
        if (phase === 0 && ntRegion) {
          this.exAttrTile = addr & 0x3FF;
        } else if (phase === 1 && ntRegion) {
          const v = this.exRam[this.exAttrTile];
          this.exAttrChrBank = (v & 0x3F) | (this.chrUpper << 6);
          return ((v >> 6) & 3) * 0x55; // same palette in all four 2-bit groups
        } else if (phase >= 2 && !ntRegion) {
          const bank = wrap(this.exAttrChrBank, Math.max((this.chrMem.length / 4096) | 0, 1));
          return this.chrMem[bank * 4096 + (addr & 0xFFF)];
        }
      }
    }

    if (ntRegion) return this.ntLookup(addr, ciram);
    return this.chrLookup(addr);
  }

  // Mixed with the same non-linear curves the 2A03 uses for its own pulses/DMC.
  audioOutput() {
    return MMC5_PULSE_MIX[this.pulse1.output() + this.pulse2.output()] + MMC5_PCM_MIX[this.pcmOutput];
  }

  saveState() {
    const s = super.saveState();
    s.prgBank = this.prgBank.slice();
    s.chrA = this.chrA.slice();
    s.chrB = this.chrB.slice();
    s.exRam = this.exRam.slice();
    s.slotIsRam = this.slotIsRam.slice();
    s.slotOpen = this.slotOpen.slice();
    s.slotOffset = this.slotOffset.slice();
    s.pulse1 = this.pulse1.save();
    s.pulse2 = this.pulse2.save();
    return s;
  }
  loadState(s) {
    super.loadState(s);
    for (let i = 0; i < 4; i++) this.prgBank[i] = s.prgBank[i];
    for (let i = 0; i < 8; i++) this.chrA[i] = s.chrA[i];
    for (let i = 0; i < 4; i++) this.chrB[i] = s.chrB[i];
    this.exRam.set(s.exRam);
    for (let i = 0; i < 5; i++) { this.slotIsRam[i] = s.slotIsRam[i]; this.slotOpen[i] = s.slotOpen[i]; this.slotOffset[i] = s.slotOffset[i]; }
    this.pulse1.load(s.pulse1);
    this.pulse2.load(s.pulse2);
  }
}

// ---------------------------------------------------------------------------------------------
// A loaded .nes image: parses the iNES/NES 2.0 header, sizes ROM/RAM the way the real board
// populates them, picks the Mapper, and fronts it for the bus/PPU.
// ---------------------------------------------------------------------------------------------

// NES 2.0 ROM sizes: plain unit count, or (when the MSB nibble is $F) the exponent-multiplier form.
function nes20Size(lsb, msb, unit) {
  if (msb === 0x0F) {
    const exp = lsb >> 2, mul = (lsb & 3) * 2 + 1;
    return Math.pow(2, exp) * mul;
  }
  return ((msb << 8) | lsb) * unit;
}

function isSupported(id) {
  switch (id) {
    case 0: case 1: case 2: case 3: case 4: case 5: case 7: case 9: case 10: case 11: case 13:
    case 22: case 28: case 34: case 66: case 94: case 105: case 118: case 119: case 155: case 180: case 185: case 206:
      return true;
    default: return false;
  }
}

function defaultChrRamSize(mapperID) {
  if (mapperID === 28) return 32768;     // Action 53
  return mapperID === 13 ? 16384 : 8192; // CPROM carries 16KB; every other RAM board 8KB
}

// What the real board family carries when the header doesn't say
function defaultPrgRamSize(mapperID, battery, chrIsRam) {
  switch (mapperID) {
    case 0: return battery ? 8192 : 0;           // Family BASIC is the only NROM with RAM
    case 1: case 155: case 105: return 8192;     // SNROM/SKROM/SOROM-class default
    case 4: case 118: return 8192;               // TKROM/TSROM/TLSROM
    case 5: return 65536;                        // ExROM: without a header size, give every bank select something to hit
    case 10: return 8192;                        // FxROM
    case 34: return chrIsRam ? 0 : 8192;         // BNROM: none; NINA-001: 8KB
    default: return 0;
  }
}

function createMapper(id) {
  switch (id) {
    case 0: return new MapperNROM();
    case 1: case 155: return new MapperMMC1(id === 155);
    case 2: case 94: case 180: return new MapperUxROM(id);
    case 3: case 185: return new MapperCNROM(id === 185);
    case 4: case 118: case 119: case 206: return new MapperMMC3(id);
    case 5: return new MapperMMC5();
    case 7: return new MapperAxROM();
    case 9: case 10: return new MapperMMC2(id === 10);
    case 11: return new MapperColorDreams();
    case 13: return new MapperCPROM();
    case 22: return new MapperVRC2a();
    case 28: return new MapperAction53();
    case 34: return new MapperBNROM();
    case 66: return new MapperGxROM();
    case 105: return new MapperEvent();
    default: throw new Error("mapper " + id);
  }
}

class Cartridge {
  // file: Uint8Array holding the whole .nes file
  constructor(file) {
    if (file.length < 16) throw new Error("Invalid iNES ROM file (header too short)");
    const header = file.subarray(0, 16);
    if (header[0] !== 0x4E || header[1] !== 0x45 || header[2] !== 0x53 || header[3] !== 0x1A) {
      throw new Error("Not a valid iNES ROM file header");
    }

    const flags6 = header[6];
    const flags7 = header[7];
    this.nes20 = (flags7 & 0x0C) === 0x08;
    // iNES 1.0 files written by old tools often carry junk in bytes 7-15 ("DiskDude!");
    // the convention is to trust only the low mapper nibble then.
    const archaic = !this.nes20 && (header[12] !== 0 || header[13] !== 0 || header[14] !== 0 || header[15] !== 0);

    let mapper = (flags6 >> 4);
    let sub = 0;
    let prgSize, chrSize, prgRamSize, chrRamSize;
    if (this.nes20) {
      mapper |= (flags7 & 0xF0) | ((header[8] & 0x0F) << 8);
      sub = (header[8] & 0xF0) >> 4;
      prgSize = nes20Size(header[4], header[9] & 0x0F, 16384);
      chrSize = nes20Size(header[5], (header[9] & 0xF0) >> 4, 8192);
      const prgRamShift = header[10] & 0x0F, prgNvShift = (header[10] & 0xF0) >> 4;
      const chrRamShift = header[11] & 0x0F, chrNvShift = (header[11] & 0xF0) >> 4;
      prgRamSize = Math.max(prgRamShift === 0 ? 0 : (64 << prgRamShift), prgNvShift === 0 ? 0 : (64 << prgNvShift));
      chrRamSize = Math.max(chrRamShift === 0 ? 0 : (64 << chrRamShift), chrNvShift === 0 ? 0 : (64 << chrNvShift));
    } else {
      if (!archaic) mapper |= (flags7 & 0xF0);
      prgSize = header[4] * 16384;
      chrSize = header[5] * 8192;
      prgRamSize = -1; // decided per board below
      chrRamSize = -1;
    }
    this.mapperID = mapper;
    this.submapper = sub;
    this.battery = (flags6 & 0x02) !== 0;
    this.fourScreen = (flags6 & 0x08) !== 0;
    this.headerMirrorHorizontal = (flags6 & 0x01) === 0;

    if (!isSupported(this.mapperID)) {
      throw new Error("Unsupported mapper " + this.mapperID + " - supported boards: "
        + "NROM, SxROM/MMC1, UxROM, UN1ROM, CNROM, TxROM/MMC3, HKROM/MMC6, TxSROM, TQROM, DxROM, "
        + "ExROM/MMC5, AxROM, PxROM/MMC2, FxROM/MMC4, CPROM, BNROM/NINA-001, GxROM, NES-EVENT, "
        + "Color Dreams, VRC2a, Action 53");
    }

    let pos = 16;
    if ((flags6 & 0x04) !== 0) pos += 512; // trainer

    // A truncated image leaves the rest zero (like an unprogrammed ROM).
    this.prgRom = new Uint8Array(Math.max(prgSize, 16384));
    const prgLen = Math.max(0, Math.min(prgSize, this.prgRom.length, file.length - pos));
    this.prgRom.set(file.subarray(pos, pos + prgLen));
    pos += Math.min(prgSize, this.prgRom.length);

    if (chrSize === 0) {
      this.chrIsRam = true;
      if (chrRamSize <= 0) chrRamSize = defaultChrRamSize(this.mapperID);
      this.chrMem = new Uint8Array(chrRamSize);
    } else {
      this.chrIsRam = false;
      this.chrMem = new Uint8Array(chrSize);
      const chrLen = Math.max(0, Math.min(chrSize, file.length - pos));
      this.chrMem.set(file.subarray(pos, pos + chrLen));
    }

    if (prgRamSize < 0) {
      // iNES 1.0: byte 8 is the PRG RAM size in 8KB units, but 0 historically meant
      // "8KB if the board has any", so fall back to what the board carries.
      const b8 = archaic ? 0 : header[8];
      prgRamSize = b8 !== 0 ? b8 * 8192 : defaultPrgRamSize(this.mapperID, this.battery, this.chrIsRam);
    }
    this.prgRam = new Uint8Array(prgRamSize);

    this.cpu = null;
    this.mapper = createMapper(this.mapperID);
    this.mapper.init(this);
    this.mapper.reset();
  }

  headerMirroring() {
    return this.fourScreen ? FOUR_SCREEN : (this.headerMirrorHorizontal ? HORIZONTAL : VERTICAL);
  }

  connectCPU(cpu) {
    this.cpu = cpu;
    this.mapper.connectCPU(cpu);
  }

  getBoardName() { return this.mapper.name(); }

  describeHeader() {
    return "Mapper " + this.mapperID + (this.nes20 ? "." + this.submapper : "") + " (" + this.mapper.name() + "), "
      + "PRG ROM " + (this.prgRom.length / 1024) + "KB, CHR " + (this.chrIsRam ? "RAM " : "ROM ") + (this.chrMem.length / 1024) + "KB";
  }

  // Back to power-on (CHR RAM, PRG RAM, mapper registers), so repeated replays of one input log
  // are deterministic.
  hardReset() {
    if (this.chrIsRam) this.chrMem.fill(0);
    fillPowerOnPattern(this.prgRam); // same SRAM boot pattern as the console's work RAM
    this.mapper.reset();
  }

  // TAS greenzone checkpoint: ROM and header never change, so only CHR RAM, PRG RAM and the
  // mapper's own registers are captured.
  snapshot() {
    return {
      chrRam: this.chrIsRam ? this.chrMem.slice() : null,
      prgRam: this.prgRam.length > 0 ? this.prgRam.slice() : null,
      mapper: this.mapper.saveState()
    };
  }

  restore(s) {
    if (this.chrIsRam && s.chrRam !== null) this.chrMem.set(s.chrRam);
    if (s.prgRam !== null) this.prgRam.set(s.prgRam);
    this.mapper.loadState(s.mapper);
  }
}

NES.Cartridge = Cartridge;
NES.fillPowerOnPattern = fillPowerOnPattern;
})(typeof globalThis !== "undefined" ? globalThis : this);
