// 2A03 APU - JavaScript port of APU.java from the Java NES emulator.
// Pulse x2, triangle, noise, DMC and the frame sequencer, mixed in getOutputSample() and
// downsampled to the sound card's rate in clock(). Also models the DMC DMA/IRQ interaction with the CPU.
(function (global) {
"use strict";
const NES = global.NES || (global.NES = {});

// At power-on and reset the frame counter behaves as if $4017 had been written 9-12 CPU cycles
// before the first instruction runs. The CPU here starts on the reset vector at once, so the
// sequencer is given the head start.
const RESET_FRAME_PHASE = 5;

// Applies a channel's parked length reload: dropped if the length clock of the same CPU cycle
// changed the counter (the clock wins), or if the channel was disabled meanwhile.
function resolveLengthWrite(ch) {
  const v = ch.lenReloadPending;
  ch.lenReloadPending = -1;
  ch.lenHaltOld = -1;
  if (v >= 0 && ch.enabled && ch.lengthCounter === ch.lenReloadPrev) ch.lengthCounter = v;
}

const CPU_HZ = 1789773.0;
const MAX_RATE_ADJUST = 0.01;
const RATE_CHECK_INTERVAL = 128; // output samples between rate checks

const LENGTH_TABLE = [
  10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
  12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30
];
// Indexed by duty * 8 + sequence position.
const DUTY_TABLE = new Uint8Array([
  0, 1, 0, 0, 0, 0, 0, 0,
  0, 1, 1, 0, 0, 0, 0, 0,
  0, 1, 1, 1, 1, 0, 0, 0,
  1, 0, 0, 1, 1, 1, 1, 1
]);
const TRIANGLE_SEQUENCE = new Uint8Array([
  15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15
]);
const NOISE_PERIOD_TABLE = [
  4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068
];
const DMC_RATE_TABLE = [
  428, 380, 340, 320, 286, 254, 226, 214, 190, 160, 142, 128, 106, 84, 72, 54
];

// The mixer's two non-linear formulas, precomputed for every possible channel level so mixing a
// sample is two table reads. PULSE_MIX is indexed by pulse1 + pulse2 (0-30), TND_MIX by
// triangle (0-15) << 11 | noise (0-15) << 7 | dmc (0-127).
const PULSE_MIX = new Float64Array(31);
for (let i = 1; i < 31; i++) PULSE_MIX[i] = 95.88 / ((8128.0 / i) + 100.0);
const TND_MIX = new Float64Array(16 * 16 * 128);
for (let t = 0; t < 16; t++) {
  for (let n = 0; n < 16; n++) {
    for (let d = 0; d < 128; d++) {
      TND_MIX[(t << 11) | (n << 7) | d] = (t === 0 && n === 0 && d === 0) ? 0.0
        : 159.79 / (1.0 / ((t / 8227.0) + (n / 12241.0) + (d / 22638.0)) + 100.0);
    }
  }
}

// Savestate helpers: a channel is saved as the flat array of its field values.
function saveFields(fields, obj) {
  const values = new Array(fields.length);
  for (let i = 0; i < fields.length; i++) values[i] = obj[fields[i]];
  return values;
}
function loadFields(fields, values, obj) {
  for (let i = 0; i < fields.length; i++) obj[fields[i]] = values[i];
}

// -----------------------------------------------------------------
// Envelope (shared shape used by both pulse channels and noise)
// -----------------------------------------------------------------
const ENVELOPE_FIELDS = ["loop", "constantVolume", "volume", "start", "divider", "decay"];
class Envelope {
  constructor() {
    this.loop = false;
    this.constantVolume = false;
    this.volume = 0; // also divider period
    this.start = false;
    this.divider = 0;
    this.decay = 0;
  }

  writeControl(val) {
    this.loop = (val & 0x20) !== 0;
    this.constantVolume = (val & 0x10) !== 0;
    this.volume = val & 0x0F;
  }

  clock() {
    if (this.start) {
      this.start = false;
      this.decay = 15;
      this.divider = this.volume;
    } else if (this.divider === 0) {
      this.divider = this.volume;
      if (this.decay > 0) this.decay--;
      else if (this.loop) this.decay = 15;
    } else {
      this.divider--;
    }
  }

  output() { return this.constantVolume ? this.volume : this.decay; }
}

// -----------------------------------------------------------------
// Pulse channel
// -----------------------------------------------------------------
const PULSE_FIELDS = ["enabled", "duty", "lengthHalt", "sweepEnabled", "sweepNegate", "sweepReload",
  "sweepPeriod", "sweepShift", "sweepDivider", "timerPeriod", "timerValue", "sequencePos", "lengthCounter",
  "lenReloadPending", "lenReloadPrev", "lenHaltOld"];
class Pulse {
  constructor(isPulse1) {
    this.isPulse1 = isPulse1;
    this.enabled = false;
    this.duty = 0;
    this.lengthHalt = false;
    this.envelope = new Envelope();
    this.sweepEnabled = false; this.sweepNegate = false; this.sweepReload = false;
    this.sweepPeriod = 0; this.sweepShift = 0; this.sweepDivider = 0;
    this.timerPeriod = 0; this.timerValue = 0; this.sequencePos = 0;
    this.lengthCounter = 0;
    // A length reload / halt write parked until the frame sequencer step of the same CPU cycle
    // has run (see APU.resolveLengthWrites). -1 = nothing parked.
    this.lenReloadPending = -1; this.lenReloadPrev = 0; this.lenHaltOld = -1;
  }

  writeReg0(val) {
    this.duty = (val >> 6) & 0x03;
    if (this.lenHaltOld < 0) this.lenHaltOld = this.lengthHalt ? 1 : 0;
    this.lengthHalt = (val & 0x20) !== 0;
    this.envelope.writeControl(val);
  }

  writeReg1(val) { // sweep
    this.sweepEnabled = (val & 0x80) !== 0;
    this.sweepPeriod = (val >> 4) & 0x07;
    this.sweepNegate = (val & 0x08) !== 0;
    this.sweepShift = val & 0x07;
    this.sweepReload = true;
  }

  writeReg2(val) { this.timerPeriod = (this.timerPeriod & 0x0700) | val; }

  writeReg3(val) {
    this.timerPeriod = (this.timerPeriod & 0x00FF) | ((val & 0x07) << 8);
    if (this.enabled) { this.lenReloadPending = LENGTH_TABLE[(val >> 3) & 0x1F]; this.lenReloadPrev = this.lengthCounter; }
    this.envelope.start = true;
    // Hardware restarts the sequencer phase on $4003/$4007 writes.
    this.sequencePos = 0;
  }

  targetPeriod() {
    let change = this.timerPeriod >> this.sweepShift;
    if (this.sweepNegate) change = this.isPulse1 ? -change - 1 : -change;
    return this.timerPeriod + change;
  }

  isMuted() { return this.timerPeriod < 8 || this.targetPeriod() > 0x7FF; }

  clockTimer() {
    if (this.timerValue === 0) {
      this.timerValue = this.timerPeriod;
      this.sequencePos = (this.sequencePos - 1) & 7;
    } else {
      this.timerValue--;
    }
  }

  clockEnvelope() { this.envelope.clock(); }

  clockSweep() {
    const target = this.targetPeriod();
    if (this.sweepDivider === 0 && this.sweepEnabled && this.sweepShift > 0 && !this.isMuted()) {
      this.timerPeriod = target;
    }
    if (this.sweepDivider === 0 || this.sweepReload) {
      this.sweepDivider = this.sweepPeriod;
      this.sweepReload = false;
    } else {
      this.sweepDivider--;
    }
  }

  clockLength() {
    const halt = this.lenHaltOld >= 0 ? this.lenHaltOld === 1 : this.lengthHalt;
    if (!halt && this.lengthCounter > 0) this.lengthCounter--;
  }

  output() {
    if (this.lengthCounter === 0 || this.isMuted()) return 0;
    return DUTY_TABLE[(this.duty << 3) | this.sequencePos] * this.envelope.output();
  }

  snapshot() { return [saveFields(PULSE_FIELDS, this), saveFields(ENVELOPE_FIELDS, this.envelope)]; }
  restore(s) {
    loadFields(PULSE_FIELDS, s[0], this);
    loadFields(ENVELOPE_FIELDS, s[1], this.envelope);
  }
}

// -----------------------------------------------------------------
// Triangle channel
// -----------------------------------------------------------------
const TRIANGLE_FIELDS = ["enabled", "controlFlag", "linearReloadValue", "linearReloadFlag", "linearCounter",
  "timerPeriod", "timerValue", "sequencePos", "lengthCounter",
  "lenReloadPending", "lenReloadPrev", "lenHaltOld"];
class Triangle {
  constructor() {
    this.enabled = false;
    this.controlFlag = false; // also the length-counter halt flag
    this.linearReloadValue = 0;
    this.linearReloadFlag = false;
    this.linearCounter = 0;
    this.timerPeriod = 0; this.timerValue = 0; this.sequencePos = 0;
    this.lengthCounter = 0;
    // A length reload / halt write parked until the frame sequencer step of the same CPU cycle
    // has run (see APU.resolveLengthWrites). -1 = nothing parked.
    this.lenReloadPending = -1; this.lenReloadPrev = 0; this.lenHaltOld = -1;
  }

  writeReg0(val) {
    if (this.lenHaltOld < 0) this.lenHaltOld = this.controlFlag ? 1 : 0;
    this.controlFlag = (val & 0x80) !== 0;
    this.linearReloadValue = val & 0x7F;
  }

  writeTimerLo(val) { this.timerPeriod = (this.timerPeriod & 0x0700) | val; }

  writeReg3(val) {
    this.timerPeriod = (this.timerPeriod & 0x00FF) | ((val & 0x07) << 8);
    if (this.enabled) { this.lenReloadPending = LENGTH_TABLE[(val >> 3) & 0x1F]; this.lenReloadPrev = this.lengthCounter; }
    this.linearReloadFlag = true;
  }

  clockTimer() {
    if (this.timerValue === 0) {
      this.timerValue = this.timerPeriod;
      if (this.lengthCounter > 0 && this.linearCounter > 0) this.sequencePos = (this.sequencePos + 1) & 31;
    } else {
      this.timerValue--;
    }
  }

  clockLinear() {
    if (this.linearReloadFlag) this.linearCounter = this.linearReloadValue;
    else if (this.linearCounter > 0) this.linearCounter--;
    if (!this.controlFlag) this.linearReloadFlag = false;
  }

  clockLength() {
    const halt = this.lenHaltOld >= 0 ? this.lenHaltOld === 1 : this.controlFlag;
    if (!halt && this.lengthCounter > 0) this.lengthCounter--;
  }

  output() { return TRIANGLE_SEQUENCE[this.sequencePos]; }

  snapshot() { return saveFields(TRIANGLE_FIELDS, this); }
  restore(s) { loadFields(TRIANGLE_FIELDS, s, this); }
}

// -----------------------------------------------------------------
// Noise channel
// -----------------------------------------------------------------
const NOISE_FIELDS = ["enabled", "lengthHalt", "mode", "periodIndex", "timerValue", "shiftRegister", "lengthCounter",
  "lenReloadPending", "lenReloadPrev", "lenHaltOld"];
class Noise {
  constructor() {
    this.enabled = false;
    this.lengthHalt = false;
    this.envelope = new Envelope();
    this.mode = false;
    this.periodIndex = 0;
    this.timerValue = 0;
    this.shiftRegister = 1;
    this.lengthCounter = 0;
    // A length reload / halt write parked until the frame sequencer step of the same CPU cycle
    // has run (see APU.resolveLengthWrites). -1 = nothing parked.
    this.lenReloadPending = -1; this.lenReloadPrev = 0; this.lenHaltOld = -1;
  }

  writeReg0(val) {
    if (this.lenHaltOld < 0) this.lenHaltOld = this.lengthHalt ? 1 : 0;
    this.lengthHalt = (val & 0x20) !== 0;
    this.envelope.writeControl(val);
  }

  writeReg2(val) {
    this.mode = (val & 0x80) !== 0;
    this.periodIndex = val & 0x0F;
  }

  writeReg3(val) {
    if (this.enabled) { this.lenReloadPending = LENGTH_TABLE[(val >> 3) & 0x1F]; this.lenReloadPrev = this.lengthCounter; }
    this.envelope.start = true;
  }

  clockTimer() {
    if (this.timerValue === 0) {
      // NOISE_PERIOD_TABLE is in CPU cycles but this timer runs on the divide-by-2 APU clock.
      this.timerValue = (NOISE_PERIOD_TABLE[this.periodIndex] >> 1) - 1;
      const feedback = (this.shiftRegister & 1) ^ ((this.shiftRegister >> (this.mode ? 6 : 1)) & 1);
      this.shiftRegister = (this.shiftRegister >> 1) | (feedback << 14);
    } else {
      this.timerValue--;
    }
  }

  clockEnvelope() { this.envelope.clock(); }

  clockLength() {
    const halt = this.lenHaltOld >= 0 ? this.lenHaltOld === 1 : this.lengthHalt;
    if (!halt && this.lengthCounter > 0) this.lengthCounter--;
  }

  output() {
    if (this.lengthCounter === 0 || (this.shiftRegister & 1) !== 0) return 0;
    return this.envelope.output();
  }

  snapshot() { return [saveFields(NOISE_FIELDS, this), saveFields(ENVELOPE_FIELDS, this.envelope)]; }
  restore(s) {
    loadFields(NOISE_FIELDS, s[0], this);
    loadFields(ENVELOPE_FIELDS, s[1], this.envelope);
  }
}

// -----------------------------------------------------------------
// DMC channel
// -----------------------------------------------------------------
const DMC_FIELDS = ["irqEnable", "loop", "rateIndex", "outputLevel", "sampleAddress", "sampleLength",
  "currentAddress", "bytesRemaining", "timerValue", "bufferHasData", "bufferByte", "silence",
  "shiftRegister", "bitsRemaining", "dmaPending", "irqFlag", "enableDelay", "naturalEndGraceCycles",
  "abortedDmaDelay"];
class Dmc {
  constructor(apu) {
    this.apu = apu;
    this.irqEnable = false;
    this.loop = false;
    this.rateIndex = 0;
    this.outputLevel = 0;
    this.sampleAddress = 0; this.sampleLength = 0;
    this.currentAddress = 0; this.bytesRemaining = 0;

    this.timerValue = 0;
    this.bufferHasData = false;
    this.bufferByte = 0;
    this.silence = true;
    this.shiftRegister = 0;
    this.bitsRemaining = 8;

    this.dmaPending = false;
    this.irqFlag = false;

    // Cycles left until a pending restart reloads currentAddress/bytesRemaining; 0 = none pending.
    this.enableDelay = 0;
    // Implicit DMA Abort ("1-cycle DMA") grace window, counting down after a non-looping sample's last byte.
    this.naturalEndGraceCycles = 0;
    // Cycles left before a phantom aborted DMA is asserted; 0 = none scheduled.
    this.abortedDmaDelay = 0;
  }

  sampleJustEndedNaturally() { return this.naturalEndGraceCycles > 0; }

  writeReg0(val) {
    this.irqEnable = (val & 0x80) !== 0;
    this.loop = (val & 0x40) !== 0;
    this.rateIndex = val & 0x0F;
    if (!this.irqEnable) { this.irqFlag = false; this.apu.updateIrqLine(); }
  }

  writeDirectLoad(val) { this.outputLevel = val & 0x7F; }
  writeSampleAddress(val) { this.sampleAddress = 0xC000 + (val * 64); }
  writeSampleLength(val) { this.sampleLength = (val * 16) + 1; }

  // $4015 DMC-enable restart takes effect 3 CPU cycles later on real hardware.
  writeEnableFlag(enable) {
    const cpu = this.apu.cpu;
    if (!enable) {
      // Explicit DMA Abort: disabling 1-2 cycles before a reload DMA would fire still starts
      // a phantom DMA, aborted after one cycle.
      const reloadArmed = this.bitsRemaining === 0 && this.bufferHasData && this.bytesRemaining > 0;
      if (!this.dmaPending && reloadArmed && this.timerValue + 1 <= 2 && cpu !== null) {
        cpu.startAbortedDmcDma();
      }
      this.bytesRemaining = 0;
      this.enableDelay = 0;
      this.naturalEndGraceCycles = 0;
      if (cpu !== null) cpu.cancelDmcDma();
    } else if (this.bytesRemaining === 0 && this.enableDelay === 0) {
      this.enableDelay = 2;
    }
  }

  // isReload: a "load" DMA halts on a get cycle, a "reload" DMA halts on a put cycle.
  requestDma(isReload) {
    if (this.dmaPending || this.bytesRemaining === 0) return;
    this.dmaPending = true;
    if (this.apu.cpu !== null) this.apu.cpu.requestDmcDma(this.currentAddress, isReload);
  }

  // Variant of requestDma() for the fused 1-cycle DMA case.
  requestDma1Cycle() {
    if (this.dmaPending || this.bytesRemaining === 0) return;
    this.dmaPending = true;
    if (this.apu.cpu !== null) this.apu.cpu.requestDmcDma1Cycle(this.currentAddress);
  }

  dmaCompleted(value) {
    this.dmaPending = false;
    // If disabled while in flight, bytesRemaining was forced to 0 - discard the byte.
    if (this.bytesRemaining === 0) return;
    this.bufferByte = value & 0xFF;
    this.bufferHasData = true;
    this.currentAddress = (this.currentAddress + 1) & 0xFFFF;
    if (this.currentAddress < 0x8000) this.currentAddress = 0x8000; // sample space wraps to $8000
    this.bytesRemaining--;
    if (this.bytesRemaining === 0) {
      if (this.loop) {
        this.currentAddress = this.sampleAddress;
        this.bytesRemaining = this.sampleLength;
      } else {
        // Opens the grace window a fresh $4015 re-enable can fuse with.
        this.naturalEndGraceCycles = 3;
        // Implicit DMA Abort: same phantom 1-cycle DMA as the explicit case.
        if (this.bitsRemaining === 0 && this.timerValue + 1 <= 2) this.abortedDmaDelay = 3;
        if (this.irqEnable) {
          this.irqFlag = true;
          this.apu.updateIrqLine();
        }
      }
    }
  }

  clockTimer() {
    const cpu = this.apu.cpu;
    if (this.abortedDmaDelay > 0 && --this.abortedDmaDelay === 0 && cpu !== null) cpu.startAbortedDmcDma();
    if (this.enableDelay > 0) {
      this.enableDelay--;
      if (this.enableDelay === 0) {
        this.currentAddress = this.sampleAddress;
        this.bytesRemaining = this.sampleLength;
        if (!this.bufferHasData) {
          // Within the natural-end grace window: fuse into the 1-cycle DMA. Otherwise an ordinary fresh DMA.
          if (this.sampleJustEndedNaturally()) {
            this.naturalEndGraceCycles = 0;
            this.requestDma1Cycle();
          } else {
            this.requestDma(false); // load DMA
          }
        }
      }
    }

    if (this.timerValue === 0) {
      // DMC_RATE_TABLE entries are the exact cycle interval, so subtract 1 here.
      this.timerValue = DMC_RATE_TABLE[this.rateIndex] - 1;

      if (this.bitsRemaining === 0) {
        this.bitsRemaining = 8;
        if (this.bufferHasData) {
          this.shiftRegister = this.bufferByte;
          this.bufferHasData = false;
          this.silence = false;
          if (this.bytesRemaining > 0) this.requestDma(true); // reload DMA
        } else {
          this.silence = true;
        }
      }

      if (!this.silence) {
        if ((this.shiftRegister & 1) !== 0) { if (this.outputLevel <= 125) this.outputLevel += 2; }
        else { if (this.outputLevel >= 2) this.outputLevel -= 2; }
      }
      this.shiftRegister >>= 1;
      this.bitsRemaining--;
    } else {
      this.timerValue--;
    }

    // Let the grace window expire on its own if unused above.
    if (this.naturalEndGraceCycles > 0) this.naturalEndGraceCycles--;
  }

  snapshot() { return saveFields(DMC_FIELDS, this); }
  restore(s) { loadFields(DMC_FIELDS, s, this); }
}

const APU_FIELDS = ["sampleCycleAccumulator", "outputAccum", "outputCount", "fiveStepMode", "irqInhibit",
  "frameIrqFlag", "frameCycle", "resetDelay", "apuCycleToggle", "frameIrqClearAfterCycle", "frameIrqAssertPending"];

class APU {
  constructor() {
    this.cpu = null;
    this.bus = null;

    // Audio output. audioSink(sample) receives the raw mixer output (~0.0-1.0) at sampleRate;
    // while it is null no audio is mixed at all (seeking/scrubbing is silent and faster).
    this.audioSink = null;
    this.sampleRate = 44100.0;
    // getQueuedSamples() reports how much audio is waiting to be played (or -1 if unknown); the output
    // rate is nudged a fraction of a percent to hold that queue near targetQueueSamples.
    this.getQueuedSamples = null;
    this.targetQueueSamples = 2646;
    this.outputSampleHz = this.sampleRate;
    this.samplesSinceRateCheck = 0;
    this.queuedAverage = -1;

    this.sampleCycleAccumulator = 0;
    this.outputAccum = 0;
    this.outputCount = 0;
    // The mixed level of the five channels, reused every cycle until mixDirty says one of them
    // may have changed. Derived from the channels, so not part of a savestate.
    this.mixCached = 0.0;
    this.mixDirty = true;
    // True from a length/halt register write until the next clock() has resolved it.
    this.lenWritesPending = false;

    this.pulse1 = new Pulse(true);
    this.pulse2 = new Pulse(false);
    this.triangle = new Triangle();
    this.noise = new Noise();
    this.dmc = new Dmc(this);

    // Frame sequencer
    this.fiveStepMode = false;
    this.irqInhibit = false;
    this.frameIrqFlag = false;
    this.frameCycle = 0;
    this.resetDelay = 0;
    this.apuCycleToggle = false;
    // CPU cycle of a pending $4015 read's frame-IRQ-flag clear; -1 = none pending.
    this.frameIrqClearAfterCycle = -1;
    // The IRQ level detector follows the $4015 flag one CPU cycle behind.
    this.frameIrqAssertPending = false;
  }

  connectCPU(cpu) { this.cpu = cpu; }
  connectBus(bus) { this.bus = bus; }

  setSampleRate(hz) {
    this.sampleRate = hz;
    this.outputSampleHz = hz;
    this.queuedAverage = -1;
  }

  // ---- savestates (TAS greenzone) ----
  snapshot() {
    return {
      apu: saveFields(APU_FIELDS, this),
      pulse1: this.pulse1.snapshot(),
      pulse2: this.pulse2.snapshot(),
      triangle: this.triangle.snapshot(),
      noise: this.noise.snapshot(),
      dmc: this.dmc.snapshot()
    };
  }

  restore(s) {
    loadFields(APU_FIELDS, s.apu, this);
    this.mixDirty = true;
    this.lenWritesPending = true;
    this.pulse1.restore(s.pulse1);
    this.pulse2.restore(s.pulse2);
    this.triangle.restore(s.triangle);
    this.noise.restore(s.noise);
    this.dmc.restore(s.dmc);
  }

  // Full power-on reset.
  reset() {
    this.pulse1 = new Pulse(true);
    this.pulse2 = new Pulse(false);
    this.triangle = new Triangle();
    this.noise = new Noise();
    this.dmc = new Dmc(this);
    this.mixDirty = true;
    this.fiveStepMode = false;
    this.irqInhibit = false;
    this.frameIrqFlag = false;
    this.frameIrqClearAfterCycle = -1;
    this.frameIrqAssertPending = false;
    this.frameCycle = RESET_FRAME_PHASE;
    this.lenWritesPending = false;
    this.resetDelay = 0;
    this.apuCycleToggle = false;
    this.sampleCycleAccumulator = 0;
    this.outputAccum = 0;
    this.outputCount = 0;
  }

  // Reset button: registers keep their values but $4015 acts as if written $00, the triangle sequencer
  // restarts at step 0, DMC output keeps only bit 0 and the frame counter restarts in its current mode.
  softReset() {
    this.mixDirty = true;
    this.pulse1.enabled = false; this.pulse1.lengthCounter = 0;
    this.pulse2.enabled = false; this.pulse2.lengthCounter = 0;
    this.triangle.enabled = false; this.triangle.lengthCounter = 0;
    this.triangle.sequencePos = 0;
    this.noise.enabled = false; this.noise.lengthCounter = 0;
    this.dmc.writeEnableFlag(false);
    this.dmc.irqFlag = false;
    this.dmc.outputLevel &= 1;
    this.frameIrqFlag = false;
    this.frameIrqClearAfterCycle = -1;
    this.frameIrqAssertPending = false;
    this.frameCycle = RESET_FRAME_PHASE;
    this.resolveLengthWrites(false);
    this.resetDelay = 0;
    this.apuCycleToggle = false;
    this.updateIrqLine();
  }

  // A register write and a length clock on the same CPU cycle resolve clock-first: the clock still
  // sees the old halt flag, and a reload is dropped if that clock changed a non-zero counter. The
  // frame sequencer step that coincides with a write runs in the next clock() call, so writes are
  // parked on the channel until that step is done. apply=false just discards them.
  resolveLengthWrites(apply) {
    this.lenWritesPending = false;
    this.mixDirty = true;
    const chans = [this.pulse1, this.pulse2, this.triangle, this.noise];
    for (let i = 0; i < 4; i++) {
      const ch = chans[i];
      if (apply) resolveLengthWrite(ch);
      else { ch.lenReloadPending = -1; ch.lenHaltOld = -1; }
    }
  }

  clockQuarterFrame() {
    this.mixDirty = true;
    this.pulse1.clockEnvelope();
    this.pulse2.clockEnvelope();
    this.noise.clockEnvelope();
    this.triangle.clockLinear();
  }

  clockHalfFrame() {
    this.mixDirty = true;
    this.pulse1.clockLength();
    this.pulse2.clockLength();
    this.triangle.clockLength();
    this.noise.clockLength();
    this.pulse1.clockSweep();
    this.pulse2.clockSweep();
  }

  updateIrqLine() {
    if (this.cpu === null) return;
    // The IRQ line is only pulled low when not suppressed, even though the $4015 flag itself can be set.
    if ((this.frameIrqFlag && !this.irqInhibit) || this.dmc.irqFlag) this.cpu.raiseIRQ();
    else this.cpu.clearIRQ();
  }

  // One CPU cycle.
  clock() {
    const cpu = this.cpu;
    // Deferred $4015 IRQ-flag clear, on the first "get" cycle after the read.
    if (this.frameIrqClearAfterCycle >= 0 && cpu !== null
        && cpu.totalCycles > this.frameIrqClearAfterCycle && (cpu.totalCycles & 1) === 0) {
      this.frameIrqClearAfterCycle = -1;
      this.frameIrqFlag = false;
      this.updateIrqLine();
    }

    if (this.frameIrqAssertPending) {
      this.frameIrqAssertPending = false;
      this.updateIrqLine();
    }

    if (this.resetDelay > 0) {
      this.resetDelay--;
      if (this.resetDelay === 0) {
        this.frameCycle = 0;
        if (this.fiveStepMode) { this.clockQuarterFrame(); this.clockHalfFrame(); }
      }
    } else {
      // The sequencer only does anything on a handful of cycles (see stepFrameSequencer).
      const fc = ++this.frameCycle;
      if (fc >= 7457 && (fc === 7457 || fc === 14913 || fc === 22371 || fc >= 29828)) this.stepFrameSequencer();
    }
    if (this.lenWritesPending) this.resolveLengthWrites(true);

    // Triangle/DMC are clocked off the raw CPU clock; pulse/noise use the divide-by-2 APU cycle.
    // A timer that runs out here steps its channel's output, which makes the cached mix stale
    // (a channel whose length counter is 0 is silent whatever its sequencer does).
    const triangle = this.triangle, dmc = this.dmc;
    if (triangle.timerValue === 0 && triangle.lengthCounter > 0 && triangle.linearCounter > 0) this.mixDirty = true;
    triangle.clockTimer();
    const dmcLevel = dmc.outputLevel;
    dmc.clockTimer();
    if (dmc.outputLevel !== dmcLevel) this.mixDirty = true;
    this.apuCycleToggle = !this.apuCycleToggle;
    if (this.apuCycleToggle) {
      const pulse1 = this.pulse1, pulse2 = this.pulse2, noise = this.noise;
      if ((pulse1.timerValue === 0 && pulse1.lengthCounter !== 0) || (pulse2.timerValue === 0 && pulse2.lengthCounter !== 0)
          || (noise.timerValue === 0 && noise.lengthCounter !== 0)) this.mixDirty = true;
      pulse1.clockTimer();
      pulse2.clockTimer();
      noise.clockTimer();
    }

    // Box-filter downsample to the output rate; the remainder is tracked so the ratio doesn't drift.
    const sink = this.audioSink;
    if (sink !== null) {
      this.outputAccum += this.getOutputSample();
      this.outputCount++;
      this.sampleCycleAccumulator += this.outputSampleHz;
      if (this.sampleCycleAccumulator >= CPU_HZ) {
        this.sampleCycleAccumulator -= CPU_HZ;
        sink(this.outputAccum / this.outputCount);
        if (++this.samplesSinceRateCheck >= RATE_CHECK_INTERVAL) {
          this.samplesSinceRateCheck = 0;
          this.adjustOutputRate();
        }
        this.outputAccum = 0;
        this.outputCount = 0;
      }
    }
  }

  // Proportional control on a smoothed queue depth: the emulator and the sound card run off different
  // clocks, so without this the queue starves (dropouts) or overflows (dropped audio).
  adjustOutputRate() {
    const baseHz = this.sampleRate;
    const queued = this.getQueuedSamples !== null ? this.getQueuedSamples() : -1;
    if (queued < 0) { this.outputSampleHz = baseHz; this.queuedAverage = -1; return; }
    if (this.queuedAverage < 0) this.queuedAverage = queued;
    else this.queuedAverage += (queued - this.queuedAverage) * 0.05;
    const target = this.targetQueueSamples;
    let error = (target - this.queuedAverage) / target;
    if (error > 1) error = 1;
    if (error < -1) error = -1;
    this.outputSampleHz = baseHz * (1.0 + MAX_RATE_ADJUST * error);
  }

  stepFrameSequencer() {
    if (!this.fiveStepMode) {
      switch (this.frameCycle) {
        case 7457: this.clockQuarterFrame(); break;
        case 14913: this.clockQuarterFrame(); this.clockHalfFrame(); break;
        case 22371: this.clockQuarterFrame(); break;
        // The set-interrupt-flag signal spans 3 cycles: unconditional on the first two,
        // the suppress flag decides on the third.
        case 29828:
          this.frameIrqFlag = true;
          this.frameIrqAssertPending = true;
          break;
        case 29829:
          this.clockQuarterFrame();
          this.clockHalfFrame();
          this.frameIrqFlag = true;
          this.frameIrqAssertPending = true;
          break;
        case 29830:
          this.frameIrqFlag = !this.irqInhibit;
          this.frameIrqAssertPending = true;
          this.frameCycle = 0;
          break;
        default: break;
      }
    } else {
      switch (this.frameCycle) {
        case 7457: this.clockQuarterFrame(); break;
        case 14913: this.clockQuarterFrame(); this.clockHalfFrame(); break;
        case 22371: this.clockQuarterFrame(); break;
        case 37281:
          this.clockQuarterFrame();
          this.clockHalfFrame();
          break;
        case 37282:
          this.frameCycle = 0;
          break;
        default: break;
      }
    }
  }

  // ---- CPU-facing DMC DMA callbacks ----
  dmcDmaCompleted(value) { this.dmc.dmaCompleted(value); }
  // A pending 1-cycle DMA got dropped (the next cycle was a write).
  dmcDma1CycleDropped() { this.dmc.dmaPending = false; }
  dmcDmaAborted() { this.dmc.dmaPending = false; }

  // ---- register interface ----
  cpuRead(address) {
    const cpu = this.cpu;
    if (address === 0x4015) {
      let val = 0;
      if (this.pulse1.lengthCounter > 0) val |= 0x01;
      if (this.pulse2.lengthCounter > 0) val |= 0x02;
      if (this.triangle.lengthCounter > 0) val |= 0x04;
      if (this.noise.lengthCounter > 0) val |= 0x08;
      if (this.dmc.bytesRemaining > 0) val |= 0x10;
      if (this.frameIrqFlag) val |= 0x40;
      if (this.dmc.irqFlag) val |= 0x80;
      // Bit 5 is open bus, sourced from the CPU's internal data bus latch.
      val = (val & ~0x20) | ((cpu !== null ? cpu.internalDataBus : 0) & 0x20);

      // Reading $4015 clears the frame IRQ flag, deferred to the next "get" cycle.
      if (this.frameIrqFlag) this.frameIrqClearAfterCycle = (cpu !== null) ? cpu.totalCycles : -1;
      return val & 0xFF;
    }
    // Every other APU register is write-only; the caller gets open bus.
    return cpu !== null ? cpu.dataBus : 0;
  }

  // Side-effect-free read for the memory viewer.
  debugRead(address) {
    if (address !== 0x4015) return this.cpu !== null ? this.cpu.dataBus : 0;
    let val = 0;
    if (this.pulse1.lengthCounter > 0) val |= 0x01;
    if (this.pulse2.lengthCounter > 0) val |= 0x02;
    if (this.triangle.lengthCounter > 0) val |= 0x04;
    if (this.noise.lengthCounter > 0) val |= 0x08;
    if (this.dmc.bytesRemaining > 0) val |= 0x10;
    if (this.frameIrqFlag) val |= 0x40;
    if (this.dmc.irqFlag) val |= 0x80;
    return val | ((this.cpu !== null ? this.cpu.internalDataBus : 0) & 0x20);
  }

  cpuWrite(address, data) {
    const val = data & 0xFF;
    this.mixDirty = true; // any register write can change what a channel outputs
    this.lenWritesPending = true;
    switch (address) {
      case 0x4000: this.pulse1.writeReg0(val); break;
      case 0x4001: this.pulse1.writeReg1(val); break;
      case 0x4002: this.pulse1.writeReg2(val); break;
      case 0x4003: this.pulse1.writeReg3(val); break;

      case 0x4004: this.pulse2.writeReg0(val); break;
      case 0x4005: this.pulse2.writeReg1(val); break;
      case 0x4006: this.pulse2.writeReg2(val); break;
      case 0x4007: this.pulse2.writeReg3(val); break;

      case 0x4008: this.triangle.writeReg0(val); break;
      case 0x4009: break; // unused
      case 0x400A: this.triangle.writeTimerLo(val); break;
      case 0x400B: this.triangle.writeReg3(val); break;

      case 0x400C: this.noise.writeReg0(val); break;
      case 0x400D: break; // unused
      case 0x400E: this.noise.writeReg2(val); break;
      case 0x400F: this.noise.writeReg3(val); break;

      case 0x4010: this.dmc.writeReg0(val); break;
      case 0x4011: this.dmc.writeDirectLoad(val); break;
      case 0x4012: this.dmc.writeSampleAddress(val); break;
      case 0x4013: this.dmc.writeSampleLength(val); break;

      case 0x4015: {
        this.pulse1.enabled = (val & 0x01) !== 0;
        if (!this.pulse1.enabled) this.pulse1.lengthCounter = 0;
        this.pulse2.enabled = (val & 0x02) !== 0;
        if (!this.pulse2.enabled) this.pulse2.lengthCounter = 0;
        this.triangle.enabled = (val & 0x04) !== 0;
        if (!this.triangle.enabled) this.triangle.lengthCounter = 0;
        this.noise.enabled = (val & 0x08) !== 0;
        if (!this.noise.enabled) this.noise.lengthCounter = 0;

        this.dmc.writeEnableFlag((val & 0x10) !== 0);
        this.dmc.irqFlag = false;
        this.updateIrqLine();
        break;
      }

      case 0x4017: {
        this.fiveStepMode = (val & 0x80) !== 0;
        this.irqInhibit = (val & 0x40) !== 0;
        if (this.irqInhibit) { this.frameIrqClearAfterCycle = -1; this.frameIrqFlag = false; this.updateIrqLine(); }
        // The sequencer reset takes effect 3 cycles later on an odd write, 4 on an even one.
        this.resetDelay = (this.cpu !== null && (this.cpu.totalCycles & 1) !== 0) ? 3 : 4;
        break;
      }

      default: break;
    }
  }

  // Mixer - standard non-linear NES mixing formulas.
  getOutputSample() {
    if (this.mixDirty) {
      this.mixDirty = false;
      const pulseOut = PULSE_MIX[this.pulse1.output() + this.pulse2.output()];
      const tndOut = TND_MIX[(TRIANGLE_SEQUENCE[this.triangle.sequencePos] << 11)
        | (this.noise.output() << 7) | this.dmc.outputLevel];
      this.mixCached = pulseOut + tndOut;
    }
    return this.mixCached + (this.bus !== null ? this.bus.expansionAudio() : 0.0);
  }
}

NES.APU = APU;
})(typeof globalThis !== "undefined" ? globalThis : this);
