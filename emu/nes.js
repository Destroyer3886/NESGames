// Bus + whole-console wiring - JavaScript port of Bus.java, Zapper.java and the frame loop from NESEmulator.java.
// Load order: cpu.js, ppu.js, apu.js, cartridge.js, then this file.
(function (global) {
"use strict";
const NES = global.NES || (global.NES = {});

// NES Zapper light gun. Drives bits 3 (light sense, active LOW) and 4 (trigger) of $4016/$4017;
// it never drives bit 0, so a port with a Zapper attached reads 0 there.
//
// Light detection follows the CRT model: the photodiode only sees the electron beam, so a pixel
// counts as "lit" when the PPU has already drawn it this frame (the beam is at or past it), it was
// drawn within the last ~20 scanlines (phosphor persistence), and it is bright enough.
const ZAPPER_PERSISTENCE_SCANLINES = 20;
// Sum of R+G+B that counts as light; Mesen uses the same threshold.
const ZAPPER_BRIGHTNESS_THRESHOLD = 85;
// Small window around the aim point so a 1-pixel-wide target still registers.
const ZAPPER_DETECT_RADIUS = 1;
// The sensor can only ever look back this many rows from the bottom of the screen once a frame
// has ended, so these are the only screen rows a savestate has to remember.
const ZAPPER_FIRST_SAVED_ROW = 240 - ZAPPER_PERSISTENCE_SCANLINES;
const CPU_RESET_CYCLES = 7;

class Zapper {
  constructor(ppu) {
    this.ppu = ppu;
    // -1 = pointing away from the screen (used by games for reloading / no light)
    this.aimX = -1;
    this.aimY = -1;
    this.trigger = false;
  }

  // Movie-driven state for one frame: aim in NES pixels (either coordinate < 0 = off screen) and trigger.
  setState(x, y, trigger) {
    if (x < 0 || y < 0) { x = -1; y = -1; }
    this.aimX = x;
    this.aimY = y;
    this.trigger = trigger;
  }

  // Bits 3 and 4 as they appear on the controller port data lines.
  readBits() {
    let bits = 0;
    if (!this.isLightSensed()) bits |= 0x08; // bit 3 is 0 when light IS detected
    if (this.trigger) bits |= 0x10;
    return bits;
  }

  isLightSensed() {
    const ax = this.aimX, ay = this.aimY;
    if (ax < 0 || ay < 0) return false;
    const fb = this.ppu.framebuffer;
    const scanline = this.ppu.scanline;
    const cycle = this.ppu.cycle;
    for (let dy = -ZAPPER_DETECT_RADIUS; dy <= ZAPPER_DETECT_RADIUS; dy++) {
      const y = ay + dy;
      if (y < 0 || y >= 240) continue;
      // Only pixels the beam has already drawn this frame and that are still glowing
      if (scanline < y || scanline - y > ZAPPER_PERSISTENCE_SCANLINES) continue;
      for (let dx = -ZAPPER_DETECT_RADIUS; dx <= ZAPPER_DETECT_RADIUS; dx++) {
        const x = ax + dx;
        if (x < 0 || x >= 256) continue;
        if (scanline === y && cycle <= x) continue; // beam hasn't reached this pixel yet
        const p = fb[y * 256 + x];
        if ((p & 0xFF) + ((p >> 8) & 0xFF) + ((p >> 16) & 0xFF) >= ZAPPER_BRIGHTNESS_THRESHOLD) return true;
      }
    }
    return false;
  }

  // Savestates don't hold the screen, but right after a frame ends the sensor can still see the
  // bottom rows of it. All it cares about is "bright or not", so that is saved as one bit per pixel.
  snapshotLight() {
    const fb = this.ppu.framebuffer;
    const bits = new Uint8Array((240 - ZAPPER_FIRST_SAVED_ROW) * 32);
    for (let i = ZAPPER_FIRST_SAVED_ROW * 256, n = 0; i < 240 * 256; i++, n++) {
      const p = fb[i];
      if ((p & 0xFF) + ((p >> 8) & 0xFF) + ((p >> 16) & 0xFF) >= ZAPPER_BRIGHTNESS_THRESHOLD) bits[n >> 3] |= 1 << (n & 7);
    }
    return bits;
  }

  restoreLight(bits) {
    const fb = this.ppu.framebuffer;
    for (let i = ZAPPER_FIRST_SAVED_ROW * 256, n = 0; i < 240 * 256; i++, n++) {
      fb[i] = (bits[n >> 3] & (1 << (n & 7))) !== 0 ? 0xFFFFFFFF : 0xFF000000;
    }
  }
}

class Bus {
  constructor(ppu, apu) {
    // 2KB internal RAM ($0000-$07FF)
    this.ram = new Uint8Array(2048);
    NES.fillPowerOnPattern(this.ram);

    this.cpu = null;
    this.ppu = ppu;
    this.apu = apu;
    this.cartridge = null;

    // Controller shift registers ($4016/$4017), LSB-first: A,B,Select,Start,Up,Down,Left,Right
    this.controller1 = 0; // live button bitmask
    this.controller2 = 0;
    this.controller1Shift = 0;
    this.controller2Shift = 0;
    this.controllerStrobe = false;

    // Zapper light gun: when attached to a port it replaces that port's controller on the data lines
    // (the port's bit 0 then reads 0; the Zapper only drives bits 3 and 4).
    this.zapper = null;
    this.zapperOnPort1 = false;
    this.zapperOnPort2 = false;

    // Set by a $4016 strobe write; consumed each frame by the TAS Maker to detect lag frames
    this.strobedThisFrame = false;
    // Cycle the $4016 strobe line was last asserted; used to check if a "put" cycle occurred
    this.strobeHighSince = 0;
    // CPU cycle of the last read of each controller port. The shift register is clocked by the
    // falling edge of /OE, which stays low across back-to-back reads of the same port, so a DMC
    // DMA halt's repeated dummy reads of $4016 shift the controller only once.
    this.lastJoyRead1 = -2;
    this.lastJoyRead2 = -2;

    this.ppu.connectBus(this);
    this.apu.connectBus(this);
  }

  connectZapper(zapper) { this.zapper = zapper; }
  setZapperOnPort(port, attached) {
    if (port === 1) this.zapperOnPort1 = attached; else this.zapperOnPort2 = attached;
  }
  isZapperOnPort(port) { return port === 1 ? this.zapperOnPort1 : this.zapperOnPort2; }
  zapperAttached() { return this.zapperOnPort1 || this.zapperOnPort2; }
  zapperBits() { return this.zapper !== null ? this.zapper.readBits() : 0x08; }

  // Without a cartridge the reset vector reads open bus, so the emulator refuses to run.
  hasCartridge() { return this.cartridge !== null; }

  consumeStrobedThisFrame() {
    const result = this.strobedThisFrame;
    this.strobedThisFrame = false;
    return result;
  }

  latchControllers() {
    this.controller1Shift = this.controller1;
    this.controller2Shift = this.controller2;
  }

  setController1(buttons) {
    this.controller1 = buttons & 0xFF;
    if (this.controllerStrobe) this.controller1Shift = this.controller1;
  }

  setController2(buttons) {
    this.controller2 = buttons & 0xFF;
    if (this.controllerStrobe) this.controller2Shift = this.controller2;
  }

  connectCPU(cpu) { this.cpu = cpu; }
  insertCartridge(cart) {
    this.cartridge = cart;
    this.ppu.a12Used = cart.mapper.usesPpuA12();
  }

  // Reset button: RAM, A/X/Y, PPU VRAM/OAM/palette and mapper state are left alone;
  // the CPU re-runs its reset sequence, the PPU is held in reset and the APU is silenced.
  reset() {
    if (this.cpu !== null) this.cpu.reset();
    this.ppu.reset();
    this.apu.softReset();
    this.runCpuResetSequence(0);
  }

  // The 6502 spends 7 cycles in its reset sequence before the first instruction is fetched, and
  // the PPU is already counting dots through them. The CPU core jumps straight to the reset
  // vector, so the PPU gets those cycles here. extraDots (0-2) shifts the CPU/PPU clock alignment,
  // which a real console settles by chance at power-on; 0 is what every deterministic boot uses.
  runCpuResetSequence(extraDots) {
    for (let i = 0; i < CPU_RESET_CYCLES * 3 + extraDots; i++) this.ppu.step();
  }

  // Full power-on. Used by the TAS Maker's replay-from-power-on so replays of the same input
  // log always land on identical state. The cartridge goes first so the CPU reads its reset
  // vector through the mapper's power-on banking.
  hardReset() { this.powerOn(NES.PPU.POWER_ON_STATUS, 0, false); }

  // Power-on the way a real console does it, with what hardware leaves to chance picked at
  // random: the PPU's VBlank / sprite overflow flags, the CPU/PPU clock alignment, and a little
  // noise in work RAM (about 1 byte in 50 gets one flipped bit). Only for free play: anything
  // that replays recorded input must use hardReset() or it can desync.
  hardResetRandomized() {
    const status = (Math.random() < 0.5 ? 0x80 : 0) | (Math.random() < 0.5 ? 0x20 : 0);
    this.powerOn(status, (Math.random() * 3) | 0, true);
  }

  powerOn(ppuPowerOnStatus, alignmentDots, ramNoise) {
    if (this.cartridge !== null) this.cartridge.hardReset();
    NES.fillPowerOnPattern(this.ram);
    if (ramNoise) {
      const ram = this.ram;
      for (let i = 0; i < ram.length; i++) {
        if (((Math.random() * 50) | 0) === 0) ram[i] ^= 1 << ((Math.random() * 8) | 0);
      }
    }
    this.controller1 = 0;
    this.controller2 = 0;
    this.controller1Shift = 0;
    this.controller2Shift = 0;
    this.strobedThisFrame = false;
    this.controllerStrobe = false;
    this.strobeHighSince = 0;
    this.lastJoyRead1 = -2;
    this.lastJoyRead2 = -2;
    if (this.cpu !== null) this.cpu.powerOn();
    this.ppu.hardReset(ppuPowerOnStatus);
    this.apu.reset();
    this.runCpuResetSequence(alignmentDots);
  }

  cpuRead(address) {
    address &= 0xFFFF;

    // 1. Internal RAM, mirrored to $1FFF
    if (address <= 0x1FFF) return this.ram[address & 0x7FF];
    // 2. PPU registers, mirrored every 8 bytes
    if (address <= 0x3FFF) return this.ppu.cpuRead(0x2000 + (address & 0x0007));
    // 3. Controller port 1: shift out one bit per read; the upper 3 bits are open bus
    if (address === 0x4016) {
      if (this.zapperOnPort1) return (this.cpuOpenBus() & 0xE0) | this.zapperBits();
      let bit;
      if (this.controllerStrobe) {
        bit = this.controller1 & 0x01;
      } else {
        bit = this.controller1Shift & 0x01;
        const now = this.cpu.totalCycles;
        if (now !== this.lastJoyRead1 + 1) this.controller1Shift = (this.controller1Shift >> 1) | 0x80;
        this.lastJoyRead1 = now;
      }
      return (this.cpuOpenBus() & 0xE0) | bit;
    }
    // 4. Controller port 2
    if (address === 0x4017) {
      if (this.zapperOnPort2) return (this.cpuOpenBus() & 0xE0) | this.zapperBits();
      let bit;
      if (this.controllerStrobe) {
        bit = this.controller2 & 0x01;
      } else {
        bit = this.controller2Shift & 0x01;
        const now = this.cpu.totalCycles;
        if (now !== this.lastJoyRead2 + 1) this.controller2Shift = (this.controller2Shift >> 1) | 0x80;
        this.lastJoyRead2 = now;
      }
      return (this.cpuOpenBus() & 0xE0) | bit;
    }
    // 5. APU & direct I/O registers
    if (address >= 0x4000 && address <= 0x4015) return this.apu.cpuRead(address) & 0xFF;
    // 6. Cartridge space ($4020-$FFFF): the board answers -1 where it has no chip select
    if (address >= 0x4020) {
      if (this.cartridge !== null) {
        const v = this.cartridge.mapper.cpuRead(address);
        if (v >= 0) return v;
      }
    }
    // Anything unmapped is open bus: the floating CPU data bus
    return this.cpuOpenBus();
  }

  // Non-mutating full-address-space read for the memory viewer; no register side effects.
  debugRead(address) {
    address &= 0xFFFF;
    if (address <= 0x1FFF) return this.ram[address & 0x07FF];
    if (address <= 0x3FFF) return this.ppu.debugRead(0x2000 + (address & 0x0007)) & 0xFF;
    if (address === 0x4014) return 0; // write-only latch
    if (address === 0x4016) {
      if (this.zapperOnPort1) return this.zapperBits();
      return this.controllerStrobe ? (this.controller1 & 0x01) : (this.controller1Shift & 0x01);
    }
    if (address === 0x4017) {
      if (this.zapperOnPort2) return this.zapperBits();
      return this.controllerStrobe ? (this.controller2 & 0x01) : (this.controller2Shift & 0x01);
    }
    if (address >= 0x4000 && address <= 0x4015) return this.apu.debugRead(address) & 0xFF;
    if (address >= 0x4020) {
      if (this.cartridge !== null) {
        const v = this.cartridge.mapper.cpuPeek(address);
        if (v >= 0) return v;
      }
      return this.cpuOpenBus();
    }
    return 0;
  }

  // Current value of the CPU's floating data bus, returned for open-bus reads
  cpuOpenBus() { return this.cpu !== null ? (this.cpu.dataBus & 0xFF) : 0; }

  cpuWrite(address, data) {
    address &= 0xFFFF;
    data &= 0xFF;

    // 1. Internal RAM, mirrored to $1FFF
    if (address <= 0x1FFF) {
      this.ram[address & 0x07FF] = data;
    }
    // 2. PPU registers. The cartridge connector carries these writes too.
    else if (address <= 0x3FFF) {
      this.ppu.cpuWrite(0x2000 + (address & 0x0007), data);
      if (this.cartridge !== null) this.cartridge.mapper.cpuBusSnoop(address, data);
    }
    // 3. OAM DMA: copies a 256-byte page into PPU OAM, stalling the CPU
    else if (address === 0x4014) {
      if (this.cpu !== null) this.cpu.startOamDma(data);
    }
    // 4. Controller strobe: while high, the shift registers continuously reload from the
    //    buttons; the falling edge latches them
    else if (address === 0x4016) {
      const cpu = this.cpu;
      // Any write with bit 0 set strobes the controllers, so the TAS Maker can detect lag frames
      if ((data & 0x01) !== 0) this.strobedThisFrame = true;
      const nowHigh = (data & 0x01) !== 0;
      // The strobe only asserts parallel-load; the latch happens on CPU "put" cycles. totalCycles
      // isn't incremented yet for this write's cycle, so an even value here means a put cycle.
      if (nowHigh && !this.controllerStrobe) {
        this.strobeHighSince = cpu.totalCycles;
        if ((cpu.totalCycles & 1) === 0) this.latchControllers();
      } else if (!nowHigh && this.controllerStrobe) {
        // Falling edge: latch if any cycle in the asserted window was a put cycle
        const first = this.strobeHighSince, last = cpu.totalCycles - 1;
        if ((first & 1) === 0 || last > first) this.latchControllers();
      }
      this.controllerStrobe = nowHigh;
    }
    // 5. APU & direct I/O registers, incl. the $4017 frame counter
    else if (address >= 0x4000 && address <= 0x4017) {
      this.apu.cpuWrite(address, data);
    }
    // 6. Cartridge space
    else if (address >= 0x4020) {
      if (this.cartridge !== null) this.cartridge.mapper.cpuWrite(address, data);
    }
  }

  // ---- savestates (TAS greenzone): a full machine snapshot ----
  snapshot() {
    return {
      cpu: this.cpu.snapshot(),
      ppu: this.ppu.snapshot(),
      apu: this.apu.snapshot(),
      ram: this.ram.slice(),
      cart: this.cartridge !== null ? this.cartridge.snapshot() : null,
      controller1: this.controller1, controller2: this.controller2,
      controller1Shift: this.controller1Shift, controller2Shift: this.controller2Shift,
      controllerStrobe: this.controllerStrobe,
      strobedThisFrame: this.strobedThisFrame,
      strobeHighSince: this.strobeHighSince,
      lastJoyRead1: this.lastJoyRead1, lastJoyRead2: this.lastJoyRead2,
      // Only a Zapper reads the screen back, so only then does a savestate need its light pattern.
      zapper: this.zapper !== null && this.zapperAttached()
        ? { x: this.zapper.aimX, y: this.zapper.aimY, trigger: this.zapper.trigger, light: this.zapper.snapshotLight() }
        : null
    };
  }

  restore(s) {
    this.cpu.restore(s.cpu);
    this.ppu.restore(s.ppu);
    this.apu.restore(s.apu);
    this.ram.set(s.ram);
    if (this.cartridge !== null && s.cart !== null) this.cartridge.restore(s.cart);
    this.controller1 = s.controller1; this.controller2 = s.controller2;
    this.controller1Shift = s.controller1Shift; this.controller2Shift = s.controller2Shift;
    this.controllerStrobe = s.controllerStrobe;
    this.strobedThisFrame = s.strobedThisFrame;
    this.strobeHighSince = s.strobeHighSince;
    this.lastJoyRead1 = s.lastJoyRead1 !== undefined ? s.lastJoyRead1 : -2;
    this.lastJoyRead2 = s.lastJoyRead2 !== undefined ? s.lastJoyRead2 : -2;
    if (this.zapper !== null && s.zapper) {
      this.zapper.setState(s.zapper.x, s.zapper.y, s.zapper.trigger);
      this.zapper.restoreLight(s.zapper.light);
    }
  }

  // ---- PPU bus -> cartridge connector ----
  ppuReadCartridge(address) {
    if (this.cartridge !== null) return this.cartridge.mapper.chrRead(address & 0x1FFF) & 0xFF;
    return 0;
  }

  ppuWriteCartridge(address, data) {
    if (this.cartridge !== null) this.cartridge.mapper.chrWrite(address & 0x1FFF, data & 0xFF);
  }

  // Nametable space ($2000-$2FFF): the board routes the four logical tables onto the PPU's 4KB
  // ciram; without a cartridge, vertical mirroring.
  ppuNtRead(address, ciram) {
    if (this.cartridge !== null) return this.cartridge.mapper.ntRead(address & 0x2FFF, ciram) & 0xFF;
    return ciram[address & 0x7FF];
  }
  ppuNtPeek(address, ciram) {
    if (this.cartridge !== null) return this.cartridge.mapper.ntPeek(address & 0x2FFF, ciram) & 0xFF;
    return ciram[address & 0x7FF];
  }
  ppuNtWrite(address, data, ciram) {
    if (this.cartridge !== null) this.cartridge.mapper.ntWrite(address & 0x2FFF, data & 0xFF, ciram);
    else ciram[address & 0x7FF] = data;
  }

  // Called whenever PPU address line A12 changes level, to drive MMC3-style scanline counters
  ppuA12(high) {
    if (this.cartridge !== null) this.cartridge.mapper.ppuA12(high);
  }

  // One CPU cycle elapsed; boards with cycle-counting timers advance here
  cpuCycle() {
    if (this.cartridge !== null) this.cartridge.mapper.cpuClock();
  }

  // Expansion audio from the board, summed into the APU mixer
  expansionAudio() {
    return this.cartridge !== null ? this.cartridge.mapper.audioOutput() : 0.0;
  }
}

// The whole console: CPU + PPU + APU + bus, wired the same way NESEmulator's constructor does it.
class Console {
  constructor() {
    this.ppu = new NES.PPU();
    this.apu = new NES.APU();
    this.bus = new Bus(this.ppu, this.apu);
    this.cpu = new NES.CPU();

    this.cpu.connectBus(this.bus);
    this.bus.connectCPU(this.cpu);
    this.ppu.connectCPU(this.cpu);
    this.apu.connectCPU(this.cpu);
    this.cpu.connectAPU(this.apu);

    this.zapper = new Zapper(this.ppu);
    this.bus.connectZapper(this.zapper);
  }

  romLoaded() { return this.bus.hasCartridge(); }

  // romBytes: Uint8Array of a .nes file. Throws an Error with a readable message if it can't be used.
  // Inserting a cartridge is a power-on, not a reset-button press. randomPowerOn boots with
  // hardware's unpredictable power-on state (free play only; see Bus.hardResetRandomized).
  loadRom(romBytes, randomPowerOn) {
    const cart = new NES.Cartridge(romBytes);
    cart.connectCPU(this.cpu);
    this.bus.insertCartridge(cart);
    if (randomPowerOn) this.bus.hardResetRandomized(); else this.bus.hardReset();
    return cart;
  }

  // One CPU cycle. The APU is clocked before the CPU: on real hardware DMC RDY and APU IRQ are
  // visible to the CPU's interrupt/DMA-halt check this same cycle. The PPU runs 3 dots per CPU cycle.
  clockCycle() {
    this.apu.clock();
    this.cpu.step();
    this.ppu.step3();
  }

  // Runs until the PPU reports VBlank start rather than a fixed cycle count - a real NTSC frame
  // (89341/89342 dots) doesn't divide evenly into CPU cycles.
  runFrame() {
    const apu = this.apu, cpu = this.cpu, ppu = this.ppu;
    do {
      apu.clock();
      cpu.step();
      ppu.step3();
    } while (!ppu.consumeVBlankStart());
  }

  // Savestates need the CPU between instructions, and a frame doesn't end on an instruction
  // boundary, so this clocks the few extra cycles until it is.
  runToInstructionBoundary() {
    while (!this.cpu.isAtInstructionBoundary()) this.clockCycle();
  }

  snapshot() { return this.bus.snapshot(); }
  restore(s) { this.bus.restore(s); }
}

NES.Bus = Bus;
NES.Zapper = Zapper;
NES.Console = Console;
})(typeof globalThis !== "undefined" ? globalThis : this);
