// 6502 CPU core - JavaScript port of CPU.java from the Java NES emulator.
// Cycle-stepped: every call to step() is exactly one CPU cycle. Each instruction is a
// self-extending chain of "micro-ops" (one closure per bus cycle), just like the Java version.
(function (global) {
"use strict";
const NES = global.NES || (global.NES = {});

// Status register flags
const C = 1 << 0; // Carry
const Z = 1 << 1; // Zero
const I = 1 << 2; // Interrupt disable
const D = 1 << 3; // Decimal (unused on the NES)
const B = 1 << 4; // Break
const U = 1 << 5; // Unused
const V = 1 << 6; // Overflow
const N = 1 << 7; // Negative

// Addressing modes
const IMP = 0, ACC = 1, IMM = 2, ZP0 = 3, ZPX = 4, ZPY = 5, REL = 6,
      ABS = 7, ABX = 8, ABY = 9, IND = 10, IZX = 11, IZY = 12;
// Instruction shapes
const READ = 0, WRITE = 1, RMW = 2, OTHER = 3;

function makeOp(name, mode, type, official) {
  return { name, mode, type, isOfficial: official, highByteCorruption: false,
           readOp: null, writeOp: null, plainWriteOp: null, rmwOp: null, customFirst: null,
           firstCycle: null, finalCycle: null };
}
function R(name, mode, op, official) { const o = makeOp(name, mode, READ, official); o.readOp = op; return o; }
function W(name, mode, op, official) { const o = makeOp(name, mode, WRITE, official); o.writeOp = op; return o; }
function M(name, mode, op, official) { const o = makeOp(name, mode, RMW, official); o.rmwOp = op; return o; }
function O(name, mode, customFirst, official) { const o = makeOp(name, mode, OTHER, official); o.customFirst = customFirst; return o; }

// Every piece of CPU state that isn't a closure. Savestates are only taken at an instruction
// boundary (micro-op queue empty), so copying these fields is a complete snapshot.
const DEFAULTS = {
  a: 0, x: 0, y: 0, sp: 0xFD, pc: 0, status: 0x24,
  totalCycles: 0,
  // Like totalCycles but not cleared by the reset button: RESET doesn't resync the DMC put/get divider.
  dmcParityCycles: 0,
  // Floating data bus: last byte seen on a read or write; unmapped reads return it ("open bus").
  dataBus: 0,
  // Internal data bus latch: updated by every CPU read/write including $4015, never by a DMA's own read.
  internalDataBus: 0,
  addrAbs: 0, fetched: 0,
  // Address the next queued micro-op will access (used to freeze the bus when a DMC halt starts).
  pendingCycleAddr: 0,
  pageCrossed: false,
  nmiPending: false, irqPending: false,
  apuIrqLine: false, mapperIrqLine: false,
  latchedNmiPending: false, latchedIrqPending: false,
  stallCycles: 0,
  oamDmaStall: false,
  lastCycleWasWrite: false,
  lastBusAddress: 0,
  pendingOpIsWrite: false,
  dmcDmaPending: false,
  dmcDmaAddress: 0,
  dmcDmaIsReload: false,
  dmcDmaPendingVisible: false,
  dmcHalting: false,
  dmcHaltCyclesRemaining: 0,
  dmcDummyReadAddr: 0,
  oamDmaActive: false,
  oamDmaStartPending: false,
  oamDmaPage: 0,
  oamByteIndex: 0,
  oamGetDone: false,
  oamLatch: 0,
  oamAlignRemaining: 0,
  oamRealignPending: false,
  oamFrozenAddr: 0,
  dmcGetPending: false,
  dmaHaltJustEnded: false,
  cycleFollowsDmcHalt: false,
  suppressHighByteCorruptionOnWrite: false,
  dmc1CyclePending: false,
  dmc1CycleAddress: 0,
  dmc1CyclePendingVisible: false,
  dmc1CycleGetPending: false,
  dmcDmaAbortPending: false,
  dmcHaltAborted: false
};
const FIELDS = Object.keys(DEFAULTS);

class CPU {
  constructor() {
    // Explicit assignments (not Object.assign) so the JS engine keeps this object in fast-property mode.
    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 253;
    this.pc = 0;
    this.status = 36;
    this.totalCycles = 0;
    this.dmcParityCycles = 0;
    this.dataBus = 0;
    this.internalDataBus = 0;
    this.addrAbs = 0;
    this.fetched = 0;
    this.pendingCycleAddr = 0;
    this.pageCrossed = false;
    this.nmiPending = false;
    this.irqPending = false;
    this.apuIrqLine = false;
    this.mapperIrqLine = false;
    this.latchedNmiPending = false;
    this.latchedIrqPending = false;
    this.stallCycles = 0;
    this.oamDmaStall = false;
    this.lastCycleWasWrite = false;
    this.lastBusAddress = 0;
    this.pendingOpIsWrite = false;
    this.dmcDmaPending = false;
    this.dmcDmaAddress = 0;
    this.dmcDmaIsReload = false;
    this.dmcDmaPendingVisible = false;
    this.dmcHalting = false;
    this.dmcHaltCyclesRemaining = 0;
    this.dmcDummyReadAddr = 0;
    this.oamDmaActive = false;
    this.oamDmaStartPending = false;
    this.oamDmaPage = 0;
    this.oamByteIndex = 0;
    this.oamGetDone = false;
    this.oamLatch = 0;
    this.oamAlignRemaining = 0;
    this.oamRealignPending = false;
    this.oamFrozenAddr = 0;
    this.dmcGetPending = false;
    this.dmaHaltJustEnded = false;
    this.cycleFollowsDmcHalt = false;
    this.suppressHighByteCorruptionOnWrite = false;
    this.dmc1CyclePending = false;
    this.dmc1CycleAddress = 0;
    this.dmc1CyclePendingVisible = false;
    this.dmc1CycleGetPending = false;
    this.dmcDmaAbortPending = false;
    this.dmcHaltAborted = false;
    this.bus = null;
    this.apu = null;
    // Remaining bus cycles of the in-flight instruction. Self-extending: each cycle enqueues its
    // follow-up, so there is almost always just one waiting: it lives in nextOp, and microOps
    // only holds any that queue up behind it.
    this.nextOp = null;
    this.microOps = [];
    // Scratch values passed between the cycles of one instruction (see prepareOps).
    this.tmp0 = 0;
    this.tmp1 = 0;
    this.lookupTable = new Array(256);
    this.buildOpcodeTable();
    this.prepareOps();
  }

  connectBus(bus) { this.bus = bus; }
  connectAPU(apu) { this.apu = apu; }

  // True while any DMA (OAM transfer, DMC halt/fetch, or a pending $4014 request) owns the bus.
  isDmaActive() { return this.oamDmaActive || this.oamDmaStartPending || this.stallCycles > 0; }
  isOamDmaActive() { return this.oamDmaActive; }

  // Enqueues a micro-op cycle, recording its bus address for maybeStartDmcHalt().
  enqueue(addr, fn) {
    this.pendingCycleAddr = addr;
    if (this.nextOp === null) this.nextOp = fn;
    else this.microOps.push(fn);
  }

  // Real hardware polls the interrupt lines during an instruction's final cycle, not after it.
  pollInterrupts() {
    this.latchedNmiPending = this.nmiPending;
    this.latchedIrqPending = this.irqPending && (this.status & I) === 0;
  }

  // Branch cycle-4 poll (page-cross case): ORs into the cycle-2 latch so an earlier interrupt stays sticky.
  pollInterruptsBranchSecond() {
    const prevNmi = this.latchedNmiPending;
    const prevIrq = this.latchedIrqPending;
    this.pollInterrupts();
    this.latchedNmiPending = this.latchedNmiPending || prevNmi;
    this.latchedIrqPending = this.latchedIrqPending || prevIrq;
  }

  stall(cycles) { this.stallCycles += cycles; }
  stallForOamDma(cycles) { this.stallCycles += cycles; this.oamDmaStall = true; }

  requestDmcDma(address, isReload) {
    this.dmcDmaPending = true;
    this.dmcDmaAddress = address;
    this.dmcDmaIsReload = isReload;
  }

  // Implicit DMA Abort ("1-cycle DMA"): a single get with no halt/alignment; dropped if the next cycle is a write.
  requestDmcDma1Cycle(address) {
    this.dmc1CyclePending = true;
    this.dmc1CycleAddress = address;
  }

  // ---- savestates (TAS greenzone) ----
  // Precondition: isAtInstructionBoundary().
  // Returns the field values in FIELDS order (a flat array keeps each savestate small).
  snapshot() {
    const s = new Array(FIELDS.length);
    for (let i = 0; i < FIELDS.length; i++) s[i] = this[FIELDS[i]];
    return s;
  }

  restore(s) {
    for (let i = 0; i < FIELDS.length; i++) this[FIELDS[i]] = s[i];
    this.nextOp = null; this.microOps.length = 0;
  }

  // True when no instruction is in flight, so snapshot() is safe.
  isAtInstructionBoundary() { return this.nextOp === null; }

  // 1-cycle DMA variant of maybeStartDmcHalt(): steal the next free cycle, or drop entirely if it's a write.
  maybeStart1CycleDma() {
    if (!this.dmc1CyclePendingVisible) return;
    this.dmc1CyclePendingVisible = false;
    this.dmc1CyclePending = false;
    if (this.pendingOpIsWrite) {
      // Dropped silently; must also clear the APU's dmaPending latch or the DMC channel deadlocks.
      if (this.apu !== null) this.apu.dmcDma1CycleDropped();
      return;
    }
    this.dmc1CycleGetPending = true;
    this.stallCycles += 1;
  }

  // Explicit DMA Abort: stopping playback right before a reload DMA halts still starts the DMA
  // but aborts it after one cycle, or drops it if that cycle is a write.
  startAbortedDmcDma() {
    this.dmcDmaPending = true;
    this.dmcDmaPendingVisible = true;
    this.dmcDmaAddress = 0;
    this.dmcDmaIsReload = true;
    this.dmcDmaAbortPending = true;
  }

  // A latched reload request isn't disturbed by a later $4015 disable.
  cancelDmcDma() {}

  // Called from the bus's $4014 handler. Starts the OAM DMA state machine.
  startOamDma(page) {
    // A write while already in flight just updates the page (INC $4014 = two writes, one DMA).
    this.oamDmaPage = page;
    if (this.oamDmaActive || this.oamDmaStartPending) return;
    this.oamDmaStartPending = true;
    this.oamByteIndex = 0;
    this.oamGetDone = false;
    this.oamRealignPending = false;
    this.oamFrozenAddr = this.pc;
    // totalCycles isn't incremented for this cycle yet (513 vs 514 cycle parity).
    this.oamAlignRemaining = (this.totalCycles % 2 === 0) ? 1 : 2;
  }

  // Runs one OAM DMA cycle, including any DMC halt/get riding along.
  runOamDmaCycle() {
    if (!this.dmcHalting && !this.dmcGetPending && this.dmcDmaPendingVisible) {
      this.dmcDmaPendingVisible = false;
      this.dmcDmaPending = false;
      this.dmcHalting = true;
      this.dmcHaltCyclesRemaining = ((this.dmcParityCycles & 1) === 0) ? 2 : 3;
    }

    if (this.dmcHalting) {
      // The halt's dummy reads are satisfied by whatever OAM DMA is already doing this cycle.
      this.dmcHaltCyclesRemaining--;
      const haltJustFinished = this.dmcHaltCyclesRemaining <= 0;
      this.runOamPhaseCycle();
      // If OAM DMA just finished, finishOamDma() already handed the halt to the stall machinery.
      if (haltJustFinished && this.oamDmaActive) {
        this.dmcHalting = false;
        this.dmcGetPending = true;
      }
    } else if (this.dmcGetPending && this.oamAlignRemaining === 0 && !this.oamRealignPending && !this.oamGetDone) {
      // DMC's get is due and this cycle would've been one of OAM's get cycles - steal it.
      this.dmcGetPending = false;
      const value = this.dmaRead(this.dmcDmaAddress, this.oamFrozenAddr);
      if (this.apu !== null) this.apu.dmcDmaCompleted(value);
      this.oamRealignPending = true;
    } else {
      this.runOamPhaseCycle();
    }

    this.totalCycles++;
    this.dmcParityCycles++;
    if (this.bus !== null) this.bus.cpuCycle();
  }

  // Advances OAM DMA by one get/put/alignment cycle.
  runOamPhaseCycle() {
    if (this.oamAlignRemaining > 0) {
      this.oamAlignRemaining--;
      this.read(this.oamFrozenAddr); // dummy: OAM DMA hasn't started fetching bytes yet
      return;
    }
    if (this.oamRealignPending) {
      this.oamRealignPending = false;
      // The get was just stolen by DMC DMA - dummy read; the byte's get retries next cycle.
      this.read(this.oamFrozenAddr);
      return;
    }
    if (!this.oamGetDone) {
      this.oamLatch = this.dmaRead((this.oamDmaPage << 8) + this.oamByteIndex, this.oamFrozenAddr);
      this.oamGetDone = true;
    } else {
      this.write(0x2004, this.oamLatch); // each DMA byte behaves like an OAMDATA write
      this.oamGetDone = false;
      this.oamByteIndex++;
      if (this.oamByteIndex > 255) this.finishOamDma();
    }
  }

  // OAM DMA's 256 bytes are copied. Hands any DMC halt/get still in flight to the stall machinery.
  finishOamDma() {
    this.oamDmaActive = false;
    if (this.dmcHalting) {
      this.dmcDummyReadAddr = this.oamFrozenAddr;
      this.stallCycles = this.dmcHaltCyclesRemaining + 1; // +1 for the final "get" cycle itself
      this.oamDmaStall = true;
    } else if (this.dmcGetPending) {
      this.dmcGetPending = false;
      this.dmcHalting = true;
      this.dmcHaltCyclesRemaining = 0;
      this.dmcDummyReadAddr = this.oamFrozenAddr;
      this.stallCycles = 1;
      this.oamDmaStall = true;
    } else {
      // Nothing pending - resume fetching the next opcode immediately.
      this.pollInterrupts();
    }
  }

  // Called once per cycle to decide whether a pending DMC request can start halting now.
  maybeStartDmcHalt() {
    if (!this.dmcDmaPendingVisible) return;
    if (this.pendingOpIsWrite) {
      // An aborted request blocked by a write is dropped entirely; an ordinary one waits.
      if (this.dmcDmaAbortPending) {
        this.dmcDmaPendingVisible = false;
        this.dmcDmaPending = false;
        this.dmcDmaAbortPending = false;
        if (this.apu !== null) this.apu.dmcDmaAborted();
      }
      return;
    }
    // Load DMAs halt on a get cycle, so a request ready on a put cycle retries next cycle.
    if (!this.dmcDmaIsReload && !this.dmcDmaAbortPending && (this.dmcParityCycles & 1) !== 0) return;
    this.dmcDmaPendingVisible = false;
    this.dmcDmaPending = false;
    this.dmcHalting = true;
    this.dmaHaltJustEnded = true;
    // The address bus freezes at the CPU's next (not-yet-run) read target.
    this.dmcDummyReadAddr = this.nextOp === null ? this.pc : this.pendingCycleAddr;
    if (this.dmcDmaAbortPending) {
      // Aborted after this single cycle instead of the usual dummy/alignment/get sequence.
      this.dmcDmaAbortPending = false;
      this.dmcHaltAborted = true;
      this.dmcHaltCyclesRemaining = 0;
      this.stallCycles += 1;
    } else {
      // 2 halt cycles, +1 alignment unless already on a natural read cycle.
      const haltedOnGetCycle = (this.dmcParityCycles & 1) === 0;
      this.dmcHaltCyclesRemaining = haltedOnGetCycle ? 2 : 3;
      this.stallCycles += this.dmcHaltCyclesRemaining + 1; // +1 for the final "get" cycle itself
    }
  }

  // ---- bus helpers ----
  read(addr) {
    const v = this.bus.cpuRead(addr);
    // $4015 reads update only the APU's internal latch, not the external data bus.
    if (addr !== 0x4015) this.dataBus = v;
    this.internalDataBus = v;
    this.lastBusAddress = addr;
    return v;
  }

  // DMA "get" read: the halted CPU's address bus stays frozen while the DMA drives dmaAddr, and the
  // APU/IO chip-select ($4000-$401F) decodes off the frozen bus only, so both can drive the bus at once.
  dmaRead(dmaAddr, cpuAddressBus) {
    const apuActive = (cpuAddressBus & 0xFFE0) === 0x4000;
    // A DMA target in $4000-$401F isn't selected at all and must not trigger register side effects.
    if (!apuActive && (dmaAddr & 0xFFE0) === 0x4000) {
      const real = this.dataBus & 0xFF;
      this.lastBusAddress = dmaAddr;
      return real;
    }
    const real = this.bus.cpuRead(dmaAddr);
    if (!apuActive) {
      this.dataBus = real;
      this.lastBusAddress = dmaAddr;
      return real;
    }
    this.dataBus = real;
    const mirrored = 0x4000 | (dmaAddr & 0x1F);
    const result = this.bus.cpuRead(mirrored);
    // $4015 doesn't update the open-bus latch (same quirk as read()).
    if (mirrored !== 0x4015) this.dataBus = result;
    this.lastBusAddress = dmaAddr;
    return result;
  }

  write(addr, data) {
    data &= 0xFF;
    this.bus.cpuWrite(addr, data);
    this.dataBus = data;
    this.internalDataBus = data;
    this.lastBusAddress = addr;
    this.lastCycleWasWrite = true;
  }

  setFlag(flag, v) {
    if (v) this.status |= flag;
    else this.status &= ~flag;
  }

  getFlag(flag) { return (this.status & flag) !== 0; }

  // Power-on: A/X/Y cleared, S = $FD, P = $34 (I set), then the reset sequence.
  // Unlike the reset button this also clears every internal latch, so a replay from power-on
  // always starts from exactly the same machine state.
  powerOn() {
    Object.assign(this, DEFAULTS);
    this.nextOp = null; this.microOps.length = 0;
    this.a = 0; this.x = 0; this.y = 0; this.sp = 0xFD;
    this.status = 0x00 | U | I;
    this.dataBus = 0;
    this.internalDataBus = 0;
    this.lastBusAddress = 0;
    this.resetInternal();
  }

  // Reset button: A/X/Y and the other flags are untouched, S drops by 3, I is set, PC loads from $FFFC.
  reset() {
    this.sp = (this.sp - 3) & 0xFF;
    this.status |= I;
    this.resetInternal();
  }

  resetInternal() {
    const low = this.read(0xFFFC);
    const high = this.read(0xFFFD);
    this.pc = (high << 8) | low;

    this.addrAbs = 0; this.fetched = 0;
    this.nextOp = null; this.microOps.length = 0;
    this.nmiPending = false;
    this.irqPending = false;
    this.apuIrqLine = false;
    this.mapperIrqLine = false;
    this.latchedNmiPending = false;
    this.latchedIrqPending = false;
    this.stallCycles = 0;
    this.oamDmaStall = false;
    this.dmcDmaPending = false;
    this.dmcDmaPendingVisible = false;
    this.dmc1CyclePending = false;
    this.dmc1CyclePendingVisible = false;
    this.dmc1CycleGetPending = false;
    this.dmcHalting = false;
    this.dmcHaltCyclesRemaining = 0;
    this.dmcDmaAbortPending = false;
    this.dmcHaltAborted = false;
    this.dmcDmaIsReload = false;
    this.lastCycleWasWrite = false;
    this.dmaHaltJustEnded = false;
    this.cycleFollowsDmcHalt = false;
    this.suppressHighByteCorruptionOnWrite = false;
    this.oamDmaActive = false;
    this.oamByteIndex = 0;
    this.oamGetDone = false;
    this.oamRealignPending = false;
    this.oamAlignRemaining = 0;
    this.dmcGetPending = false;
    this.totalCycles = 0;
  }

  // Edge-latched: the PPU calls this once when it detects the VBlank NMI condition.
  raiseNMI() { this.nmiPending = true; }
  // $2002 read on the exact cycle VBlank was set: cancels a still-pending edge.
  cancelPendingNMI() { this.nmiPending = false; }

  // Level-sensitive IRQ lines; APU and mapper sources are kept separate so one can't clear the other's.
  raiseIRQ() { this.apuIrqLine = true; this.irqPending = true; }
  clearIRQ() { this.apuIrqLine = false; this.irqPending = this.mapperIrqLine; }
  raiseMapperIRQ() { this.mapperIrqLine = true; this.irqPending = true; }
  clearMapperIRQ() { this.mapperIrqLine = false; this.irqPending = this.apuIrqLine; }

  // Runs one clock cycle.
  step() {
    // Nothing DMA-related going on (nearly every cycle): straight to the instruction's next cycle.
    if (!this.oamDmaStartPending && !this.oamDmaActive && this.stallCycles === 0
        && !this.dmcDmaPendingVisible && !this.dmc1CyclePendingVisible) {
      this.runInstructionCycle();
    } else {
      this.stepInner();
    }
    // Snapshot pending state as of cycle end, for maybeStartDmcHalt()/maybeStart1CycleDma() next cycle.
    this.dmcDmaPendingVisible = this.dmcDmaPending;
    this.dmc1CyclePendingVisible = this.dmc1CyclePending;
  }

  stepInner() {
    // Promote a pending $4014 request once off a write cycle (a DMA can't halt on one).
    if (this.oamDmaStartPending && !this.pendingOpIsWrite) {
      this.oamDmaStartPending = false;
      this.oamDmaActive = true;
    }

    if (this.oamDmaActive) { this.runOamDmaCycle(); return; }
    if (this.stallCycles > 0) { this.runStallCycle(); return; }

    this.maybeStartDmcHalt();
    this.maybeStart1CycleDma();
    if (this.stallCycles > 0) { this.runStallCycle(); return; }

    this.runInstructionCycle();
  }

  // One cycle of ordinary execution: an opcode fetch, the start of an interrupt, or the
  // in-flight instruction's next bus cycle.
  runInstructionCycle() {
    this.lastCycleWasWrite = false;
    this.pendingOpIsWrite = false;
    this.cycleFollowsDmcHalt = this.dmaHaltJustEnded;
    this.dmaHaltJustEnded = false;

    if (this.nextOp === null) {
      if (this.latchedNmiPending) {
        this.latchedNmiPending = false;
        this.latchedIrqPending = false;
        this.nmiPending = false;
        this.enqueueInterrupt(0xFFFA);
      } else if (this.latchedIrqPending) {
        this.latchedIrqPending = false;
        this.enqueueInterrupt(0xFFFE);
      } else {
        const opcode = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xFFFF;
        this.dispatch(opcode);
        this.totalCycles++;
        this.dmcParityCycles++;
        if (this.bus !== null) this.bus.cpuCycle();
        return; // opcode fetch is the whole cycle; queued micro-ops run on later calls
      }
    }

    const op = this.nextOp;
    if (op !== null) {
      this.nextOp = this.microOps.length > 0 ? this.microOps.shift() : null;
      op();
    }
    this.totalCycles++;
    this.dmcParityCycles++;
    if (this.bus !== null) this.bus.cpuCycle();
  }

  // Runs one cycle of an in-progress DMC DMA halt (or its final "get" fetch).
  runStallCycle() {
    this.stallCycles--;
    if (this.dmc1CycleGetPending) {
      this.dmc1CycleGetPending = false;
      // No halt/alignment for this variant - the stolen cycle itself does the get.
      const busAddr = this.nextOp === null ? this.pc : this.pendingCycleAddr;
      const value = this.dmaRead(this.dmc1CycleAddress, busAddr);
      if (this.apu !== null) this.apu.dmcDmaCompleted(value);
    } else if (this.dmcHalting) {
      if (this.dmcHaltAborted) {
        // Explicit DMA Abort: this single cycle is the whole (aborted) DMA.
        this.dmcHalting = false;
        this.dmcHaltAborted = false;
        this.read(this.dmcDummyReadAddr);
        if (this.apu !== null) this.apu.dmcDmaAborted();
      } else if (this.dmcHaltCyclesRemaining > 0) {
        this.dmcHaltCyclesRemaining--;
        this.read(this.dmcDummyReadAddr); // dummy read of the pending cycle's own target address
      } else {
        this.dmcHalting = false;
        const value = this.dmaRead(this.dmcDmaAddress, this.dmcDummyReadAddr); // the actual DMA "get" cycle
        if (this.apu !== null) this.apu.dmcDmaCompleted(value);
      }
    }
    // Re-poll as RDY goes high after OAM DMA so an IRQ raised mid-DMA isn't missed (not after a DMC halt).
    if (this.stallCycles === 0 && this.oamDmaStall) {
      this.oamDmaStall = false;
      this.pollInterrupts();
    }
    this.totalCycles++;
    this.dmcParityCycles++;
    if (this.bus !== null) this.bus.cpuCycle();
  }

  // ---------------------------------------------------------------------
  // Instruction dispatch / microcode sequencing
  // ---------------------------------------------------------------------

  dispatch(opcode) {
    this.enqueue(this.pc, this.lookupTable[opcode].firstCycle);
  }

  // Builds every opcode's bus-cycle closures once, up front, so running an instruction allocates
  // nothing. A value one cycle hands to a later one travels in tmp0/tmp1 (only one instruction is
  // ever in flight, and savestates are only taken between instructions).
  prepareOps() {
    for (let i = 0; i < 256; i++) {
      const op = this.lookupTable[i];
      if (op.type === OTHER) {
        op.firstCycle = op.customFirst;
      } else {
        if (op.mode !== ACC && op.mode !== IMM) op.finalCycle = this.buildFinal(op);
        op.firstCycle = this.buildFirst(op);
      }
    }
  }

  // First cycle after the opcode fetch; for READ/WRITE/RMW opcodes it starts the
  // address-calculation chain, whose last cycle calls enqueueFinal().
  buildFirst(op) {
    switch (op.mode) {
      case ACC:
        return () => {
          this.pollInterrupts();
          this.read(this.pc); // dummy read, real hardware still reads the next byte
          this.a = op.rmwOp(this.a) & 0xFF;
        };

      case IMM:
        return () => {
          this.pollInterrupts();
          this.fetched = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          op.readOp(this.fetched);
        };

      case ZP0:
        return () => {
          this.addrAbs = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          this.enqueueFinal(op);
        };

      case ZPX:
      case ZPY: {
        const second = () => {
          const zpBase = this.tmp0;
          this.read(zpBase); // dummy read at the unindexed zero-page address
          const index = (op.mode === ZPX) ? this.x : this.y;
          this.addrAbs = (zpBase + index) & 0xFF;
          this.enqueueFinal(op);
        };
        return () => {
          const zpBase = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          this.tmp0 = zpBase;
          this.enqueue(zpBase, second);
        };
      }

      case ABS: {
        const second = () => {
          const hi = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          this.addrAbs = (hi << 8) | this.tmp0;
          this.enqueueFinal(op);
        };
        return () => {
          this.tmp0 = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          this.enqueue(this.pc, second);
        };
      }

      case ABX:
      case ABY: {
        const third = () => {
          if (op.highByteCorruption && this.cycleFollowsDmcHalt) this.suppressHighByteCorruptionOnWrite = true;
          this.read(this.tmp1);
          this.enqueueFinal(op);
        };
        const second = () => {
          const hi = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          const index = (op.mode === ABX) ? this.x : this.y;
          const base = (hi << 8) | this.tmp0;
          this.addrAbs = (base + index) & 0xFFFF;
          const crossed = (base & 0xFF00) !== (this.addrAbs & 0xFF00);
          this.pageCrossed = crossed;
          if (op.type === READ && !crossed) {
            this.enqueueFinal(op);
          } else {
            // WRITE/RMW always spend this cycle; READ only spends it on a page cross
            const uncorrectedAddr = (base & 0xFF00) | (this.addrAbs & 0xFF);
            this.tmp1 = uncorrectedAddr;
            this.enqueue(uncorrectedAddr, third);
          }
        };
        return () => {
          this.tmp0 = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          this.enqueue(this.pc, second);
        };
      }

      case IZX: {
        const fourth = () => {
          const hi = this.read((this.tmp0 + this.x + 1) & 0xFF);
          this.addrAbs = (hi << 8) | this.tmp1;
          this.enqueueFinal(op);
        };
        const third = () => {
          const zpBase = this.tmp0;
          this.tmp1 = this.read((zpBase + this.x) & 0xFF);
          const izxHi = (zpBase + this.x + 1) & 0xFF;
          this.enqueue(izxHi, fourth);
        };
        const second = () => {
          const zpBase = this.tmp0;
          this.read(zpBase); // dummy read before X is applied
          const izxLo = (zpBase + this.x) & 0xFF;
          this.enqueue(izxLo, third);
        };
        return () => {
          const zpBase = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          this.tmp0 = zpBase;
          this.enqueue(zpBase, second);
        };
      }

      case IZY: {
        const fourth = () => {
          if (op.highByteCorruption && this.cycleFollowsDmcHalt) this.suppressHighByteCorruptionOnWrite = true;
          this.read(this.tmp1);
          this.enqueueFinal(op);
        };
        const third = () => {
          const hi = this.read((this.tmp0 + 1) & 0xFF);
          const base = (hi << 8) | this.tmp1;
          this.addrAbs = (base + this.y) & 0xFFFF;
          const crossed = (base & 0xFF00) !== (this.addrAbs & 0xFF00);
          this.pageCrossed = crossed;
          if (op.type === READ && !crossed) {
            this.enqueueFinal(op);
          } else {
            const uncorrectedAddr = (base & 0xFF00) | (this.addrAbs & 0xFF);
            this.tmp1 = uncorrectedAddr;
            this.enqueue(uncorrectedAddr, fourth);
          }
        };
        const second = () => {
          const zpBase = this.tmp0;
          this.tmp1 = this.read(zpBase);
          const izyHi = (zpBase + 1) & 0xFF;
          this.enqueue(izyHi, third);
        };
        return () => {
          const zpBase = this.read(this.pc);
          this.pc = (this.pc + 1) & 0xFFFF;
          this.tmp0 = zpBase;
          this.enqueue(zpBase, second);
        };
      }

      default:
        throw new Error("Unhandled addressing mode for READ/WRITE/RMW: " + op.mode);
    }
  }

  // Final cycle(s) once addrAbs is resolved: 1 for READ/WRITE, 3 for RMW (read, dummy write-back, write).
  buildFinal(op) {
    switch (op.type) {
      case READ:
        return () => {
          this.pollInterrupts();
          this.fetched = this.read(this.addrAbs);
          op.readOp(this.fetched);
        };

      case WRITE:
        return () => {
          this.pollInterrupts();
          const suppress = this.suppressHighByteCorruptionOnWrite && op.highByteCorruption;
          this.suppressHighByteCorruptionOnWrite = false;

          let value = op.writeOp() & 0xFF;
          let addr;
          if (suppress) {
            // SHA/SHX/SHY/TAS: a DMC halt 2 cycles before the write drops the high-byte-AND term.
            value = op.plainWriteOp() & 0xFF;
            addr = this.addrAbs;
          } else {
            // SHA/SHX/SHY/TAS: on page cross, the corrupted high byte also lands on the address bus.
            addr = (op.highByteCorruption && this.pageCrossed)
              ? ((value & 0xFF) << 8) | (this.addrAbs & 0xFF)
              : this.addrAbs;
          }
          this.write(addr, value);
        };

      case RMW: {
        const third = () => {
          this.pollInterrupts();
          const result = op.rmwOp(this.fetched) & 0xFF;
          this.write(this.addrAbs, result);
        };
        const second = () => {
          this.write(this.addrAbs, this.fetched); // dummy write-back of the unmodified value
          this.enqueue(this.addrAbs, third);
          this.pendingOpIsWrite = true;
        };
        return () => {
          this.fetched = this.read(this.addrAbs);
          this.enqueue(this.addrAbs, second);
          this.pendingOpIsWrite = true;
        };
      }

      default:
        throw new Error("buildFinal called with OTHER opcode");
    }
  }

  // Queues the cycle(s) that follow the address calculation.
  enqueueFinal(op) {
    this.enqueue(this.addrAbs, op.finalCycle);
    if (op.type === WRITE) this.pendingOpIsWrite = true;
  }

  // ---------------------------------------------------------------------
  // Interrupts (NMI / IRQ / BRK) - all funnel through the same push+vector chain
  // ---------------------------------------------------------------------

  // An NMI that becomes pending during BRK/IRQ's push cycles hijacks the sequence.
  pollAndConsumeNmi() {
    if (this.nmiPending) { this.nmiPending = false; return true; }
    return false;
  }

  // NMI/IRQ take 7 cycles: 2 internal, then the shared 5-cycle push+vector chain.
  enqueueInterrupt(vector) {
    const hijackable = (vector === 0xFFFE); // only IRQ can be hijacked by NMI
    this.enqueue(this.pc, () => {
      this.read(this.pc);
      this.enqueue(this.pc, () => {
        this.read(this.pc);
        const vectorBox = { v: vector };
        if (hijackable && this.pollAndConsumeNmi()) vectorBox.v = 0xFFFA;
        this.enqueue(0x0100 + this.sp, this.pushAndVectorFirst(vectorBox, false, hijackable));
        this.pendingOpIsWrite = true;
      });
    });
  }

  // 5-cycle chain: push PCH, PCL, status, then fetch vector lo/hi.
  pushAndVectorFirst(vectorBox, pushB, hijackable) {
    return () => {
      this.pollInterrupts();
      if (hijackable && this.pollAndConsumeNmi()) vectorBox.v = 0xFFFA;
      this.write(0x0100 + this.sp, (this.pc >> 8) & 0xFF);
      this.sp = (this.sp - 1) & 0xFF;
      this.enqueue(0x0100 + this.sp, () => {
        this.pollInterrupts();
        if (hijackable && this.pollAndConsumeNmi()) vectorBox.v = 0xFFFA;
        this.write(0x0100 + this.sp, this.pc & 0xFF);
        this.sp = (this.sp - 1) & 0xFF;
        this.enqueue(0x0100 + this.sp, () => {
          if (hijackable && this.pollAndConsumeNmi()) vectorBox.v = 0xFFFA;
          this.write(0x0100 + this.sp, this.status | U | (pushB ? B : 0));
          this.sp = (this.sp - 1) & 0xFF;
          this.setFlag(I, true);
          // Poll after I is set so a still-pending IRQ can't immediately re-fire.
          this.pollInterrupts();
          this.enqueue(vectorBox.v, () => {
            const lo = this.read(vectorBox.v);
            this.enqueue(vectorBox.v + 1, () => {
              const hi = this.read(vectorBox.v + 1);
              this.pc = (hi << 8) | lo;
            });
          });
        });
        this.pendingOpIsWrite = true;
      });
      this.pendingOpIsWrite = true;
    };
  }

  // ---------------------------------------------------------------------
  // OTHER-type instruction builders
  // ---------------------------------------------------------------------

  // Shared shape for implied-mode instructions: dummy read, then the effect.
  implied(action) {
    return () => {
      // Poll before the action - matters for CLI/SEI, which must see the old I flag.
      this.pollInterrupts();
      this.read(this.pc);
      action();
    };
  }

  // Branch poll timing: not-taken polls once before cycle 2; taken re-polls before cycle 4 only on a page cross.
  branch(cond) {
    return () => {
      this.pollInterrupts();
      const rawOffset = this.read(this.pc);
      this.pc = (this.pc + 1) & 0xFFFF;
      const signedOffset = (rawOffset << 24) >> 24;

      if (!cond()) return; // not taken: 2 cycles total

      this.enqueue(this.pc, () => {
        this.read(this.pc); // dummy read, branch is being taken - no poll here
        const oldPc = this.pc;
        const target = (this.pc + signedOffset) & 0xFFFF;
        this.pc = target;

        if ((oldPc & 0xFF00) !== (target & 0xFF00)) {
          const fixupAddr = (oldPc & 0xFF00) | (target & 0xFF);
          this.enqueue(fixupAddr, () => {
            this.pollInterruptsBranchSecond();
            this.read(fixupAddr);
          });
        }
      });
    };
  }

  brk() {
    return () => {
      // BRK polls before cycle 2 too; a pending NMI here can hijack it to the NMI vector.
      this.pollInterrupts();
      const vectorBox = { v: 0xFFFE };
      if (this.pollAndConsumeNmi()) vectorBox.v = 0xFFFA;
      this.read(this.pc); // padding byte, discarded
      this.pc = (this.pc + 1) & 0xFFFF;
      this.enqueue(0x0100 + this.sp, this.pushAndVectorFirst(vectorBox, true, true));
      this.pendingOpIsWrite = true;
    };
  }

  jsr() {
    return () => {
      const lo = this.read(this.pc);
      this.pc = (this.pc + 1) & 0xFFFF;
      this.enqueue(0x0100 + this.sp, () => {
        this.read(0x0100 + this.sp); // internal delay cycle
        this.enqueue(0x0100 + this.sp, () => {
          this.write(0x0100 + this.sp, (this.pc >> 8) & 0xFF);
          this.sp = (this.sp - 1) & 0xFF;
          this.enqueue(0x0100 + this.sp, () => {
            this.write(0x0100 + this.sp, this.pc & 0xFF);
            this.sp = (this.sp - 1) & 0xFF;
            this.enqueue(this.pc, () => {
              this.pollInterrupts();
              const hi = this.read(this.pc);
              this.pc = (hi << 8) | lo;
            });
          });
          this.pendingOpIsWrite = true;
        });
        this.pendingOpIsWrite = true;
      });
    };
  }

  rts() {
    return () => {
      this.read(this.pc);
      this.enqueue(0x0100 + this.sp, () => {
        this.read(0x0100 + this.sp);
        // The next cycles increment sp before reading, so the enqueued address anticipates that.
        this.enqueue(0x0100 + ((this.sp + 1) & 0xFF), () => {
          this.sp = (this.sp + 1) & 0xFF;
          const lo = this.read(0x0100 + this.sp);
          this.enqueue(0x0100 + ((this.sp + 1) & 0xFF), () => {
            this.sp = (this.sp + 1) & 0xFF;
            const hi = this.read(0x0100 + this.sp);
            this.pc = (hi << 8) | lo;
            this.enqueue(this.pc, () => {
              // Cycle 6: dummy read at the restored return address before PC increments.
              this.read(this.pc);
              this.pollInterrupts();
              this.pc = (this.pc + 1) & 0xFFFF;
            });
          });
        });
      });
    };
  }

  rti() {
    return () => {
      this.read(this.pc);
      this.enqueue(0x0100 + this.sp, () => {
        this.read(0x0100 + this.sp);
        this.enqueue(0x0100 + ((this.sp + 1) & 0xFF), () => {
          this.sp = (this.sp + 1) & 0xFF;
          this.status = this.read(0x0100 + this.sp);
          this.status &= ~B;
          this.status |= U;
          this.enqueue(0x0100 + ((this.sp + 1) & 0xFF), () => {
            this.sp = (this.sp + 1) & 0xFF;
            const lo = this.read(0x0100 + this.sp);
            this.enqueue(0x0100 + ((this.sp + 1) & 0xFF), () => {
              this.pollInterrupts();
              this.sp = (this.sp + 1) & 0xFF;
              const hi = this.read(0x0100 + this.sp);
              this.pc = (hi << 8) | lo;
            });
          });
        });
      });
    };
  }

  pha() {
    return () => {
      this.read(this.pc);
      this.enqueue(0x0100 + this.sp, () => {
        this.pollInterrupts();
        this.write(0x0100 + this.sp, this.a);
        this.sp = (this.sp - 1) & 0xFF;
      });
      this.pendingOpIsWrite = true;
    };
  }

  php() {
    return () => {
      this.read(this.pc);
      this.enqueue(0x0100 + this.sp, () => {
        this.pollInterrupts();
        this.write(0x0100 + this.sp, this.status | B | U);
        this.sp = (this.sp - 1) & 0xFF;
      });
      this.pendingOpIsWrite = true;
    };
  }

  pla() {
    return () => {
      this.read(this.pc);
      this.enqueue(0x0100 + this.sp, () => {
        this.read(0x0100 + this.sp);
        this.enqueue(0x0100 + ((this.sp + 1) & 0xFF), () => {
          this.pollInterrupts();
          this.sp = (this.sp + 1) & 0xFF;
          this.a = this.read(0x0100 + this.sp);
          this.setFlag(Z, this.a === 0);
          this.setFlag(N, (this.a & 0x80) !== 0);
        });
      });
    };
  }

  plp() {
    return () => {
      this.read(this.pc);
      this.enqueue(0x0100 + this.sp, () => {
        this.read(0x0100 + this.sp);
        this.enqueue(0x0100 + ((this.sp + 1) & 0xFF), () => {
          // Poll before pulling status - must see the old I flag.
          this.pollInterrupts();
          this.sp = (this.sp + 1) & 0xFF;
          this.status = this.read(0x0100 + this.sp);
          // B has no physical flip-flop; it must not stay latched.
          this.status &= ~B;
          this.setFlag(U, true);
        });
      });
    };
  }

  jmpAbs() {
    return () => {
      const lo = this.read(this.pc);
      this.pc = (this.pc + 1) & 0xFFFF;
      this.enqueue(this.pc, () => {
        this.pollInterrupts();
        const hi = this.read(this.pc);
        this.pc = (hi << 8) | lo;
      });
    };
  }

  jmpInd() {
    return () => {
      const ptrLo = this.read(this.pc);
      this.pc = (this.pc + 1) & 0xFFFF;
      this.enqueue(this.pc, () => {
        const ptrHi = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xFFFF;
        const ptr = (ptrHi << 8) | ptrLo;
        this.enqueue(ptr, () => {
          const lo = this.read(ptr);
          const hiAddr = ((ptr & 0x00FF) === 0x00FF) ? (ptr & 0xFF00) : (ptr + 1);
          this.enqueue(hiAddr, () => {
            this.pollInterrupts();
            const hi = this.read(hiAddr);
            this.pc = (hi << 8) | lo;
          });
        });
      });
    };
  }

  // ---------------------------------------------------------------------
  // Instruction semantics (pure register/flag logic - no bus access)
  // ---------------------------------------------------------------------

  setZN(v) { this.setFlag(Z, v === 0); this.setFlag(N, (v & 0x80) !== 0); }

  // --- READ ops ---
  ADC(v) { const a = this.a; const temp = a + v + (this.getFlag(C) ? 1 : 0); this.setFlag(V, (~(a ^ v) & (a ^ temp) & 0x80) !== 0); this.setFlag(C, temp > 255); this.a = temp & 0xFF; this.setZN(this.a); }
  AND(v) { this.a &= v; this.setZN(this.a); }
  BIT(v) { this.setFlag(Z, (this.a & v) === 0); this.setFlag(N, (v & 0x80) !== 0); this.setFlag(V, (v & 0x40) !== 0); }
  CMP(v) { const temp = (this.a - v) & 0xFF; this.setFlag(C, this.a >= v); this.setZN(temp); }
  CPX(v) { const temp = (this.x - v) & 0xFF; this.setFlag(C, this.x >= v); this.setZN(temp); }
  CPY(v) { const temp = (this.y - v) & 0xFF; this.setFlag(C, this.y >= v); this.setZN(temp); }
  EOR(v) { this.a ^= v; this.setZN(this.a); }
  LDA(v) { this.a = v; this.setZN(this.a); }
  LDX(v) { this.x = v; this.setZN(this.x); }
  LDY(v) { this.y = v; this.setZN(this.y); }
  ORA(v) { this.a |= v; this.setZN(this.a); }
  SBC(v) { const a = this.a; const val = v ^ 0x00FF; const temp = a + val + (this.getFlag(C) ? 1 : 0); this.setFlag(C, (temp & 0x100) !== 0); this.setFlag(V, ((temp ^ a) & (temp ^ val) & 0x80) !== 0); this.a = temp & 0xFF; this.setZN(this.a); }
  NOPread(v) { }

  // --- Unofficial READ ops ---
  LAX(v) { this.a = v; this.x = v; this.setZN(this.a); }
  LAS(v) { const val = v & this.sp; this.a = val; this.x = val; this.sp = val; this.setZN(val); }
  ANC(v) { this.a &= v; this.setZN(this.a); this.setFlag(C, this.getFlag(N)); }
  ALR(v) { this.a &= v; this.setFlag(C, (this.a & 0x01) !== 0); this.a = (this.a >> 1) & 0xFF; this.setFlag(Z, this.a === 0); this.setFlag(N, false); }
  ARR(v) { this.a &= v; this.a = (this.a >> 1) | (this.getFlag(C) ? 0x80 : 0); this.setZN(this.a); this.setFlag(C, (this.a & 0x40) !== 0); this.setFlag(V, ((this.a & 0x40) ^ ((this.a & 0x20) << 1)) !== 0); }
  AXS(v) { const temp = (this.a & this.x) - v; this.setFlag(C, (this.a & this.x) >= v); this.x = temp & 0xFF; this.setZN(this.x); }
  XAA(v) { this.a = this.x & v; this.setZN(this.a); }

  // --- WRITE ops ---
  STA() { return this.a; }
  STX() { return this.x; }
  STY() { return this.y; }
  SAX() { return this.a & this.x; }
  SHX() { const high = ((this.addrAbs - this.y) >> 8) & 0xFF; return this.x & (high + 1); }
  SHY() { const high = ((this.addrAbs - this.x) >> 8) & 0xFF; return this.y & (high + 1); }
  AHX() { const high = ((this.addrAbs - this.y) >> 8) & 0xFF; return this.a & this.x & (high + 1); }
  TAS() { this.sp = this.a & this.x; const high = ((this.addrAbs - this.y) >> 8) & 0xFF; return this.sp & (high + 1); }

  // Without "&(high+1)" - written instead if a DMC halt lands 2 cycles before the write.
  SHX_plain() { return this.x; }
  SHY_plain() { return this.y; }
  AHX_plain() { return this.a & this.x; }
  TAS_plain() { return this.sp; } // TAS() already latched sp = a & x before this runs

  // --- RMW ops ---
  ASL(v) { this.setFlag(C, (v & 0x80) !== 0); const r = (v << 1) & 0xFF; this.setZN(r); return r; }
  LSR(v) { this.setFlag(C, (v & 0x01) !== 0); const r = (v >> 1) & 0xFF; this.setFlag(Z, r === 0); this.setFlag(N, false); return r; }
  ROL(v) { const r = ((v << 1) | (this.getFlag(C) ? 1 : 0)) & 0xFF; this.setFlag(C, (v & 0x80) !== 0); this.setZN(r); return r; }
  ROR(v) { const r = ((v >> 1) | (this.getFlag(C) ? 0x80 : 0)) & 0xFF; this.setFlag(C, (v & 0x01) !== 0); this.setZN(r); return r; }
  INC(v) { const r = (v + 1) & 0xFF; this.setZN(r); return r; }
  DEC(v) { const r = (v - 1) & 0xFF; this.setZN(r); return r; }

  // --- Unofficial RMW ops ---
  SLO(v) { this.setFlag(C, (v & 0x80) !== 0); const r = (v << 1) & 0xFF; this.a |= r; this.setZN(this.a); return r; }
  RLA(v) { const r = ((v << 1) | (this.getFlag(C) ? 1 : 0)) & 0xFF; this.setFlag(C, (v & 0x80) !== 0); this.a &= r; this.setZN(this.a); return r; }
  SRE(v) { this.setFlag(C, (v & 0x01) !== 0); const r = (v >> 1) & 0xFF; this.a ^= r; this.setZN(this.a); return r; }
  RRA(v) {
    const r = ((v >> 1) | (this.getFlag(C) ? 0x80 : 0)) & 0xFF;
    const carryOut = (v & 0x01) !== 0;
    this.setFlag(C, carryOut);
    const a = this.a;
    const temp = a + r + (carryOut ? 1 : 0);
    this.setFlag(V, (~(a ^ r) & (a ^ temp) & 0x80) !== 0);
    this.setFlag(C, temp > 255);
    this.a = temp & 0xFF;
    this.setZN(this.a);
    return r;
  }
  ISB(v) {
    const r = (v + 1) & 0xFF;
    const val = r ^ 0x00FF;
    const a = this.a;
    const temp = a + val + (this.getFlag(C) ? 1 : 0);
    this.setFlag(C, (temp & 0x100) !== 0);
    this.setFlag(V, ((temp ^ a) & (temp ^ val) & 0x80) !== 0);
    this.a = temp & 0xFF;
    this.setZN(this.a);
    return r;
  }
  DCP(v) { const r = (v - 1) & 0xFF; const sub = (this.a - r) & 0xFF; this.setFlag(C, this.a >= r); this.setZN(sub); return r; }

  // ---------------------------------------------------------------------
  // Full 256-opcode table
  // ---------------------------------------------------------------------
  buildOpcodeTable() {
    const t = this.lookupTable;
    t[0x00] = O("BRK", IMP, this.brk(), true);
    t[0x01] = R("ORA", IZX, (v) => this.ORA(v), true);
    t[0x02] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x03] = M("SLO", IZX, (v) => this.SLO(v), false);
    t[0x04] = R("NOP", ZP0, (v) => this.NOPread(v), false);
    t[0x05] = R("ORA", ZP0, (v) => this.ORA(v), true);
    t[0x06] = M("ASL", ZP0, (v) => this.ASL(v), true);
    t[0x07] = M("SLO", ZP0, (v) => this.SLO(v), false);
    t[0x08] = O("PHP", IMP, this.php(), true);
    t[0x09] = R("ORA", IMM, (v) => this.ORA(v), true);
    t[0x0A] = M("ASL", ACC, (v) => this.ASL(v), true);
    t[0x0B] = R("ANC", IMM, (v) => this.ANC(v), false);
    t[0x0C] = R("NOP", ABS, (v) => this.NOPread(v), false);
    t[0x0D] = R("ORA", ABS, (v) => this.ORA(v), true);
    t[0x0E] = M("ASL", ABS, (v) => this.ASL(v), true);
    t[0x0F] = M("SLO", ABS, (v) => this.SLO(v), false);
    t[0x10] = O("BPL", REL, this.branch(() => !this.getFlag(N)), true);
    t[0x11] = R("ORA", IZY, (v) => this.ORA(v), true);
    t[0x12] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x13] = M("SLO", IZY, (v) => this.SLO(v), false);
    t[0x14] = R("NOP", ZPX, (v) => this.NOPread(v), false);
    t[0x15] = R("ORA", ZPX, (v) => this.ORA(v), true);
    t[0x16] = M("ASL", ZPX, (v) => this.ASL(v), true);
    t[0x17] = M("SLO", ZPX, (v) => this.SLO(v), false);
    t[0x18] = O("CLC", IMP, this.implied(() => this.setFlag(C, false)), true);
    t[0x19] = R("ORA", ABY, (v) => this.ORA(v), true);
    t[0x1A] = O("NOP", IMP, this.implied(() => {}), false);
    t[0x1B] = M("SLO", ABY, (v) => this.SLO(v), false);
    t[0x1C] = R("NOP", ABX, (v) => this.NOPread(v), false);
    t[0x1D] = R("ORA", ABX, (v) => this.ORA(v), true);
    t[0x1E] = M("ASL", ABX, (v) => this.ASL(v), true);
    t[0x1F] = M("SLO", ABX, (v) => this.SLO(v), false);
    t[0x20] = O("JSR", ABS, this.jsr(), true);
    t[0x21] = R("AND", IZX, (v) => this.AND(v), true);
    t[0x22] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x23] = M("RLA", IZX, (v) => this.RLA(v), false);
    t[0x24] = R("BIT", ZP0, (v) => this.BIT(v), true);
    t[0x25] = R("AND", ZP0, (v) => this.AND(v), true);
    t[0x26] = M("ROL", ZP0, (v) => this.ROL(v), true);
    t[0x27] = M("RLA", ZP0, (v) => this.RLA(v), false);
    t[0x28] = O("PLP", IMP, this.plp(), true);
    t[0x29] = R("AND", IMM, (v) => this.AND(v), true);
    t[0x2A] = M("ROL", ACC, (v) => this.ROL(v), true);
    t[0x2B] = R("ANC", IMM, (v) => this.ANC(v), false);
    t[0x2C] = R("BIT", ABS, (v) => this.BIT(v), true);
    t[0x2D] = R("AND", ABS, (v) => this.AND(v), true);
    t[0x2E] = M("ROL", ABS, (v) => this.ROL(v), true);
    t[0x2F] = M("RLA", ABS, (v) => this.RLA(v), false);
    t[0x30] = O("BMI", REL, this.branch(() => this.getFlag(N)), true);
    t[0x31] = R("AND", IZY, (v) => this.AND(v), true);
    t[0x32] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x33] = M("RLA", IZY, (v) => this.RLA(v), false);
    t[0x34] = R("NOP", ZPX, (v) => this.NOPread(v), false);
    t[0x35] = R("AND", ZPX, (v) => this.AND(v), true);
    t[0x36] = M("ROL", ZPX, (v) => this.ROL(v), true);
    t[0x37] = M("RLA", ZPX, (v) => this.RLA(v), false);
    t[0x38] = O("SEC", IMP, this.implied(() => this.setFlag(C, true)), true);
    t[0x39] = R("AND", ABY, (v) => this.AND(v), true);
    t[0x3A] = O("NOP", IMP, this.implied(() => {}), false);
    t[0x3B] = M("RLA", ABY, (v) => this.RLA(v), false);
    t[0x3C] = R("NOP", ABX, (v) => this.NOPread(v), false);
    t[0x3D] = R("AND", ABX, (v) => this.AND(v), true);
    t[0x3E] = M("ROL", ABX, (v) => this.ROL(v), true);
    t[0x3F] = M("RLA", ABX, (v) => this.RLA(v), false);
    t[0x40] = O("RTI", IMP, this.rti(), true);
    t[0x41] = R("EOR", IZX, (v) => this.EOR(v), true);
    t[0x42] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x43] = M("SRE", IZX, (v) => this.SRE(v), false);
    t[0x44] = R("NOP", ZP0, (v) => this.NOPread(v), false);
    t[0x45] = R("EOR", ZP0, (v) => this.EOR(v), true);
    t[0x46] = M("LSR", ZP0, (v) => this.LSR(v), true);
    t[0x47] = M("SRE", ZP0, (v) => this.SRE(v), false);
    t[0x48] = O("PHA", IMP, this.pha(), true);
    t[0x49] = R("EOR", IMM, (v) => this.EOR(v), true);
    t[0x4A] = M("LSR", ACC, (v) => this.LSR(v), true);
    t[0x4B] = R("ALR", IMM, (v) => this.ALR(v), false);
    t[0x4C] = O("JMP", ABS, this.jmpAbs(), true);
    t[0x4D] = R("EOR", ABS, (v) => this.EOR(v), true);
    t[0x4E] = M("LSR", ABS, (v) => this.LSR(v), true);
    t[0x4F] = M("SRE", ABS, (v) => this.SRE(v), false);
    t[0x50] = O("BVC", REL, this.branch(() => !this.getFlag(V)), true);
    t[0x51] = R("EOR", IZY, (v) => this.EOR(v), true);
    t[0x52] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x53] = M("SRE", IZY, (v) => this.SRE(v), false);
    t[0x54] = R("NOP", ZPX, (v) => this.NOPread(v), false);
    t[0x55] = R("EOR", ZPX, (v) => this.EOR(v), true);
    t[0x56] = M("LSR", ZPX, (v) => this.LSR(v), true);
    t[0x57] = M("SRE", ZPX, (v) => this.SRE(v), false);
    t[0x58] = O("CLI", IMP, this.implied(() => this.setFlag(I, false)), true);
    t[0x59] = R("EOR", ABY, (v) => this.EOR(v), true);
    t[0x5A] = O("NOP", IMP, this.implied(() => {}), false);
    t[0x5B] = M("SRE", ABY, (v) => this.SRE(v), false);
    t[0x5C] = R("NOP", ABX, (v) => this.NOPread(v), false);
    t[0x5D] = R("EOR", ABX, (v) => this.EOR(v), true);
    t[0x5E] = M("LSR", ABX, (v) => this.LSR(v), true);
    t[0x5F] = M("SRE", ABX, (v) => this.SRE(v), false);
    t[0x60] = O("RTS", IMP, this.rts(), true);
    t[0x61] = R("ADC", IZX, (v) => this.ADC(v), true);
    t[0x62] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x63] = M("RRA", IZX, (v) => this.RRA(v), false);
    t[0x64] = R("NOP", ZP0, (v) => this.NOPread(v), false);
    t[0x65] = R("ADC", ZP0, (v) => this.ADC(v), true);
    t[0x66] = M("ROR", ZP0, (v) => this.ROR(v), true);
    t[0x67] = M("RRA", ZP0, (v) => this.RRA(v), false);
    t[0x68] = O("PLA", IMP, this.pla(), true);
    t[0x69] = R("ADC", IMM, (v) => this.ADC(v), true);
    t[0x6A] = M("ROR", ACC, (v) => this.ROR(v), true);
    t[0x6B] = R("ARR", IMM, (v) => this.ARR(v), false);
    t[0x6C] = O("JMP", IND, this.jmpInd(), true);
    t[0x6D] = R("ADC", ABS, (v) => this.ADC(v), true);
    t[0x6E] = M("ROR", ABS, (v) => this.ROR(v), true);
    t[0x6F] = M("RRA", ABS, (v) => this.RRA(v), false);
    t[0x70] = O("BVS", REL, this.branch(() => this.getFlag(V)), true);
    t[0x71] = R("ADC", IZY, (v) => this.ADC(v), true);
    t[0x72] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x73] = M("RRA", IZY, (v) => this.RRA(v), false);
    t[0x74] = R("NOP", ZPX, (v) => this.NOPread(v), false);
    t[0x75] = R("ADC", ZPX, (v) => this.ADC(v), true);
    t[0x76] = M("ROR", ZPX, (v) => this.ROR(v), true);
    t[0x77] = M("RRA", ZPX, (v) => this.RRA(v), false);
    t[0x78] = O("SEI", IMP, this.implied(() => this.setFlag(I, true)), true);
    t[0x79] = R("ADC", ABY, (v) => this.ADC(v), true);
    t[0x7A] = O("NOP", IMP, this.implied(() => {}), false);
    t[0x7B] = M("RRA", ABY, (v) => this.RRA(v), false);
    t[0x7C] = R("NOP", ABX, (v) => this.NOPread(v), false);
    t[0x7D] = R("ADC", ABX, (v) => this.ADC(v), true);
    t[0x7E] = M("ROR", ABX, (v) => this.ROR(v), true);
    t[0x7F] = M("RRA", ABX, (v) => this.RRA(v), false);
    t[0x80] = R("NOP", IMM, (v) => this.NOPread(v), false);
    t[0x81] = W("STA", IZX, () => this.STA(), true);
    t[0x82] = R("NOP", IMM, (v) => this.NOPread(v), false);
    t[0x83] = W("SAX", IZX, () => this.SAX(), false);
    t[0x84] = W("STY", ZP0, () => this.STY(), true);
    t[0x85] = W("STA", ZP0, () => this.STA(), true);
    t[0x86] = W("STX", ZP0, () => this.STX(), true);
    t[0x87] = W("SAX", ZP0, () => this.SAX(), false);
    t[0x88] = O("DEY", IMP, this.implied(() => { this.y = (this.y - 1) & 0xFF; this.setFlag(Z, this.y === 0); this.setFlag(N, (this.y & 0x80) !== 0); }), true);
    t[0x89] = R("NOP", IMM, (v) => this.NOPread(v), false);
    t[0x8A] = O("TXA", IMP, this.implied(() => { this.a = this.x; this.setFlag(Z, this.a === 0); this.setFlag(N, (this.a & 0x80) !== 0); }), true);
    t[0x8B] = R("XAA", IMM, (v) => this.XAA(v), false);
    t[0x8C] = W("STY", ABS, () => this.STY(), true);
    t[0x8D] = W("STA", ABS, () => this.STA(), true);
    t[0x8E] = W("STX", ABS, () => this.STX(), true);
    t[0x8F] = W("SAX", ABS, () => this.SAX(), false);
    t[0x90] = O("BCC", REL, this.branch(() => !this.getFlag(C)), true);
    t[0x91] = W("STA", IZY, () => this.STA(), true);
    t[0x92] = O("KIL", IMP, this.implied(() => {}), false);
    t[0x93] = W("AHX", IZY, () => this.AHX(), false);
    t[0x93].highByteCorruption = true;
    t[0x93].plainWriteOp = () => this.AHX_plain();
    t[0x94] = W("STY", ZPX, () => this.STY(), true);
    t[0x95] = W("STA", ZPX, () => this.STA(), true);
    t[0x96] = W("STX", ZPY, () => this.STX(), true);
    t[0x97] = W("SAX", ZPY, () => this.SAX(), false);
    t[0x98] = O("TYA", IMP, this.implied(() => { this.a = this.y; this.setFlag(Z, this.a === 0); this.setFlag(N, (this.a & 0x80) !== 0); }), true);
    t[0x99] = W("STA", ABY, () => this.STA(), true);
    t[0x9A] = O("TXS", IMP, this.implied(() => this.sp = this.x), true);
    t[0x9B] = W("TAS", ABY, () => this.TAS(), false);
    t[0x9B].highByteCorruption = true;
    t[0x9B].plainWriteOp = () => this.TAS_plain();
    t[0x9C] = W("SHY", ABX, () => this.SHY(), false);
    t[0x9C].highByteCorruption = true;
    t[0x9C].plainWriteOp = () => this.SHY_plain();
    t[0x9D] = W("STA", ABX, () => this.STA(), true);
    t[0x9E] = W("SHX", ABY, () => this.SHX(), false);
    t[0x9E].highByteCorruption = true;
    t[0x9E].plainWriteOp = () => this.SHX_plain();
    t[0x9F] = W("AHX", ABY, () => this.AHX(), false);
    t[0x9F].highByteCorruption = true;
    t[0x9F].plainWriteOp = () => this.AHX_plain();
    t[0xA0] = R("LDY", IMM, (v) => this.LDY(v), true);
    t[0xA1] = R("LDA", IZX, (v) => this.LDA(v), true);
    t[0xA2] = R("LDX", IMM, (v) => this.LDX(v), true);
    t[0xA3] = R("LAX", IZX, (v) => this.LAX(v), false);
    t[0xA4] = R("LDY", ZP0, (v) => this.LDY(v), true);
    t[0xA5] = R("LDA", ZP0, (v) => this.LDA(v), true);
    t[0xA6] = R("LDX", ZP0, (v) => this.LDX(v), true);
    t[0xA7] = R("LAX", ZP0, (v) => this.LAX(v), false);
    t[0xA8] = O("TAY", IMP, this.implied(() => { this.y = this.a; this.setFlag(Z, this.y === 0); this.setFlag(N, (this.y & 0x80) !== 0); }), true);
    t[0xA9] = R("LDA", IMM, (v) => this.LDA(v), true);
    t[0xAA] = O("TAX", IMP, this.implied(() => { this.x = this.a; this.setFlag(Z, this.x === 0); this.setFlag(N, (this.x & 0x80) !== 0); }), true);
    t[0xAB] = R("LAX", IMM, (v) => this.LAX(v), false);
    t[0xAC] = R("LDY", ABS, (v) => this.LDY(v), true);
    t[0xAD] = R("LDA", ABS, (v) => this.LDA(v), true);
    t[0xAE] = R("LDX", ABS, (v) => this.LDX(v), true);
    t[0xAF] = R("LAX", ABS, (v) => this.LAX(v), false);
    t[0xB0] = O("BCS", REL, this.branch(() => this.getFlag(C)), true);
    t[0xB1] = R("LDA", IZY, (v) => this.LDA(v), true);
    t[0xB2] = O("KIL", IMP, this.implied(() => {}), false);
    t[0xB3] = R("LAX", IZY, (v) => this.LAX(v), false);
    t[0xB4] = R("LDY", ZPX, (v) => this.LDY(v), true);
    t[0xB5] = R("LDA", ZPX, (v) => this.LDA(v), true);
    t[0xB6] = R("LDX", ZPY, (v) => this.LDX(v), true);
    t[0xB7] = R("LAX", ZPY, (v) => this.LAX(v), false);
    t[0xB8] = O("CLV", IMP, this.implied(() => this.setFlag(V, false)), true);
    t[0xB9] = R("LDA", ABY, (v) => this.LDA(v), true);
    t[0xBA] = O("TSX", IMP, this.implied(() => { this.x = this.sp; this.setFlag(Z, this.x === 0); this.setFlag(N, (this.x & 0x80) !== 0); }), true);
    t[0xBB] = R("LAS", ABY, (v) => this.LAS(v), false);
    t[0xBC] = R("LDY", ABX, (v) => this.LDY(v), true);
    t[0xBD] = R("LDA", ABX, (v) => this.LDA(v), true);
    t[0xBE] = R("LDX", ABY, (v) => this.LDX(v), true);
    t[0xBF] = R("LAX", ABY, (v) => this.LAX(v), false);
    t[0xC0] = R("CPY", IMM, (v) => this.CPY(v), true);
    t[0xC1] = R("CMP", IZX, (v) => this.CMP(v), true);
    t[0xC2] = R("NOP", IMM, (v) => this.NOPread(v), false);
    t[0xC3] = M("DCP", IZX, (v) => this.DCP(v), false);
    t[0xC4] = R("CPY", ZP0, (v) => this.CPY(v), true);
    t[0xC5] = R("CMP", ZP0, (v) => this.CMP(v), true);
    t[0xC6] = M("DEC", ZP0, (v) => this.DEC(v), true);
    t[0xC7] = M("DCP", ZP0, (v) => this.DCP(v), false);
    t[0xC8] = O("INY", IMP, this.implied(() => { this.y = (this.y + 1) & 0xFF; this.setFlag(Z, this.y === 0); this.setFlag(N, (this.y & 0x80) !== 0); }), true);
    t[0xC9] = R("CMP", IMM, (v) => this.CMP(v), true);
    t[0xCA] = O("DEX", IMP, this.implied(() => { this.x = (this.x - 1) & 0xFF; this.setFlag(Z, this.x === 0); this.setFlag(N, (this.x & 0x80) !== 0); }), true);
    t[0xCB] = R("AXS", IMM, (v) => this.AXS(v), false);
    t[0xCC] = R("CPY", ABS, (v) => this.CPY(v), true);
    t[0xCD] = R("CMP", ABS, (v) => this.CMP(v), true);
    t[0xCE] = M("DEC", ABS, (v) => this.DEC(v), true);
    t[0xCF] = M("DCP", ABS, (v) => this.DCP(v), false);
    t[0xD0] = O("BNE", REL, this.branch(() => !this.getFlag(Z)), true);
    t[0xD1] = R("CMP", IZY, (v) => this.CMP(v), true);
    t[0xD2] = O("KIL", IMP, this.implied(() => {}), false);
    t[0xD3] = M("DCP", IZY, (v) => this.DCP(v), false);
    t[0xD4] = R("NOP", ZPX, (v) => this.NOPread(v), false);
    t[0xD5] = R("CMP", ZPX, (v) => this.CMP(v), true);
    t[0xD6] = M("DEC", ZPX, (v) => this.DEC(v), true);
    t[0xD7] = M("DCP", ZPX, (v) => this.DCP(v), false);
    t[0xD8] = O("CLD", IMP, this.implied(() => this.setFlag(D, false)), true);
    t[0xD9] = R("CMP", ABY, (v) => this.CMP(v), true);
    t[0xDA] = O("NOP", IMP, this.implied(() => {}), false);
    t[0xDB] = M("DCP", ABY, (v) => this.DCP(v), false);
    t[0xDC] = R("NOP", ABX, (v) => this.NOPread(v), false);
    t[0xDD] = R("CMP", ABX, (v) => this.CMP(v), true);
    t[0xDE] = M("DEC", ABX, (v) => this.DEC(v), true);
    t[0xDF] = M("DCP", ABX, (v) => this.DCP(v), false);
    t[0xE0] = R("CPX", IMM, (v) => this.CPX(v), true);
    t[0xE1] = R("SBC", IZX, (v) => this.SBC(v), true);
    t[0xE2] = R("NOP", IMM, (v) => this.NOPread(v), false);
    t[0xE3] = M("ISB", IZX, (v) => this.ISB(v), false);
    t[0xE4] = R("CPX", ZP0, (v) => this.CPX(v), true);
    t[0xE5] = R("SBC", ZP0, (v) => this.SBC(v), true);
    t[0xE6] = M("INC", ZP0, (v) => this.INC(v), true);
    t[0xE7] = M("ISB", ZP0, (v) => this.ISB(v), false);
    t[0xE8] = O("INX", IMP, this.implied(() => { this.x = (this.x + 1) & 0xFF; this.setFlag(Z, this.x === 0); this.setFlag(N, (this.x & 0x80) !== 0); }), true);
    t[0xE9] = R("SBC", IMM, (v) => this.SBC(v), true);
    t[0xEA] = O("NOP", IMP, this.implied(() => {}), true);
    t[0xEB] = R("SBC", IMM, (v) => this.SBC(v), false);
    t[0xEC] = R("CPX", ABS, (v) => this.CPX(v), true);
    t[0xED] = R("SBC", ABS, (v) => this.SBC(v), true);
    t[0xEE] = M("INC", ABS, (v) => this.INC(v), true);
    t[0xEF] = M("ISB", ABS, (v) => this.ISB(v), false);
    t[0xF0] = O("BEQ", REL, this.branch(() => this.getFlag(Z)), true);
    t[0xF1] = R("SBC", IZY, (v) => this.SBC(v), true);
    t[0xF2] = O("KIL", IMP, this.implied(() => {}), false);
    t[0xF3] = M("ISB", IZY, (v) => this.ISB(v), false);
    t[0xF4] = R("NOP", ZPX, (v) => this.NOPread(v), false);
    t[0xF5] = R("SBC", ZPX, (v) => this.SBC(v), true);
    t[0xF6] = M("INC", ZPX, (v) => this.INC(v), true);
    t[0xF7] = M("ISB", ZPX, (v) => this.ISB(v), false);
    t[0xF8] = O("SED", IMP, this.implied(() => this.setFlag(D, true)), true);
    t[0xF9] = R("SBC", ABY, (v) => this.SBC(v), true);
    t[0xFA] = O("NOP", IMP, this.implied(() => {}), false);
    t[0xFB] = M("ISB", ABY, (v) => this.ISB(v), false);
    t[0xFC] = R("NOP", ABX, (v) => this.NOPread(v), false);
    t[0xFD] = R("SBC", ABX, (v) => this.SBC(v), true);
    t[0xFE] = M("INC", ABX, (v) => this.INC(v), true);
    t[0xFF] = M("ISB", ABX, (v) => this.ISB(v), false);
  }
}

NES.CPU = CPU;
})(typeof globalThis !== "undefined" ? globalThis : this);
