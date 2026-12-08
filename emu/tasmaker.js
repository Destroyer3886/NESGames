// TAS Maker for the web - a port of the TAS Maker window from NESEmulator.java.
// Owns the movie (one packed input value per frame), the greenzone savestates, and the on-page
// "windows": the emulator screen, the frame timeline and the optional memory viewer.
(function () {
"use strict";
const NES = window.NES;

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------
// Column order/letters: A, B, select, start, Up, Down, Left, Right (bits are LSB-first).
const BUTTON_BITS = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];
const BUTTON_NAMES = ["A", "B", "s", "S", "U", "D", "L", "R"];
const BUTTON_LABELS = ["A", "B", "s (Select)", "S (Start)", "U (Up)", "D (Down)", "L (Left)", "R (Right)"];

// A .tas file stores one packed number per frame, in the desktop emulator's layout:
//   bits 0-7    controller 1
//   bits 8-16   light gun X + 1   (0 = blank: the gun points away from the screen)
//   bits 17-25  light gun Y + 1
//   bit  26     light gun trigger
//   bits 32-39  controller 2
//   bits 40/41  Reset / Power (not editable here, but kept and played back)
// The values go past 32 bits, so they are handled as two halves instead of with bit operators.
const TWO_POW_32 = 4294967296;
const ZAPPER_MASK = 0x07FFFF00; // bits 8-26 of the low half
const P2_SHIFT_HI = 0;        // controller 2 = bits 0-7 of the high 32-bit half
const RESET_BIT_HI = 1 << 8;  // bit 40
const POWER_BIT_HI = 1 << 9;  // bit 41

const ROW_HEIGHT = 20;
const FRAME_COL_WIDTH = 64;
const BUTTON_COL_WIDTH = 34;
const GUN_COL_WIDTH = 112;
const FRAME_MS = 1000 / 60.0988;          // real NTSC frame rate
const WORK_SLICE_MS = 12;                 // emulation time per animation frame while seeking
// Memory allowed for savestates. One is kept per frame until this fills up; after that the
// TAS Maker keeps one every 2 frames, then every 4, and so on.
const CHECKPOINT_BUDGET_BYTES = 256 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Emulator + movie state
// ---------------------------------------------------------------------------------------------
const nes = new NES.Console();
let romName = "";

// Recorded per-frame input; frame k polls inputs[k-1], so row 0 is the power-on state.
// This list is the movie - seeking replays it from power-on (or the nearest savestate).
let inputs = [0];
// Parallel to inputs: whether the controllers were strobed that frame. An emulated row whose
// input was never read is a "lag frame" (red); one that was read is green.
let strobed = [false];
// Where the user wants to be: the selected row is playhead - 1.
let playhead = 1;
// Frames the live emulator state has actually executed (1 = fresh power-on).
let emuFrame = 1;
// False when an edit changed an input the live state has already consumed.
let emuValid = true;
// Number of rows (from 0) whose emulated state still matches the current inputs. Only editing
// shrinks this - seeking never does.
let validFrontier = 1;

// Greenzone savestates keyed by executed frame count, on a grid of checkpointInterval frames.
const checkpoints = new Map();
let checkpointInterval = 1;
let checkpointMaxKey = 0;
let checkpointBytes = 0; // estimated size of one savestate

// Copy/paste clipboard: a snapshot of frame values, not a live view.
let clipboard = null;
let playing = false;
let dirty = false; // unsaved edits

// Highlighted rows (inclusive range), or -1/-1 for none.
let selStart = -1, selEnd = -1;

// What is plugged into each port: "controller" or "zapper" (the light gun). Port 2 only counts
// while "Enable P2" is ticked; otherwise nothing is plugged into it.
const config = { port1: "controller", port2: "controller", enableP2: false };
// The timeline's columns for that setup (see buildColumns) and their total width.
let columns = [];
let gridWidth = 0;

// ---------------------------------------------------------------------------------------------
// Page elements
// ---------------------------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const screenCanvas = $("screen");
const screenCtx = screenCanvas.getContext("2d");
const screenImage = screenCtx.createImageData(256, 240);
const screenPixels = new Uint32Array(screenImage.data.buffer);
const screenHint = $("screenHint");
const screenWrap = $("screenWrap");
const aimMarker = $("aimMarker");
const controllersButton = $("controllersButton");
const controllerMenu = $("controllerMenu");
const port1Select = $("port1Select");
const port2Select = $("port2Select");
const enableP2Box = $("enableP2");
const memBox = $("enableMemoryViewer");
const memWindow = $("memWindow");
const memScroll = $("memScroll");
const memRowsEl = $("memRows");
const memGotoField = $("memGotoField");
const tasWindow = $("tasWindow");
const scrollEl = $("tasScroll");
const spacerEl = $("tasSpacer");
const rowsEl = $("tasRows");
const headEl = $("tasHead");
const playButton = $("playButton");
const statusEl = $("tasStatus");
const romLabel = $("romLabel");
const messageEl = $("message");

function showMessage(text, isError) {
  messageEl.textContent = text || "";
  messageEl.classList.toggle("error", !!isError);
}

// ---------------------------------------------------------------------------------------------
// Audio (Play only - seeking and scrubbing are always silent)
// ---------------------------------------------------------------------------------------------
const WORKLET_SOURCE = `
class NesAudio extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.queue = []; this.offset = 0; this.queued = 0; this.primed = false; this.ticks = 0;
    this.primeAt = options.processorOptions.primeAt;
    this.maxQueued = options.processorOptions.maxQueued;
    this.port.onmessage = (e) => {
      if (e.data === "flush") { this.queue = []; this.offset = 0; this.queued = 0; this.primed = false; return; }
      this.queue.push(e.data); this.queued += e.data.length;
      // Emulation ran ahead of playback: drop the oldest audio instead of growing forever.
      while (this.queued > this.maxQueued && this.queue.length > 1) {
        this.queued -= this.queue[0].length - this.offset; this.queue.shift(); this.offset = 0;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0][0];
    let i = 0;
    // After running dry, wait for a little headroom so every hiccup isn't an audible gap.
    if (!this.primed && this.queued >= this.primeAt) this.primed = true;
    if (this.primed) {
      while (i < out.length && this.queue.length > 0) {
        const chunk = this.queue[0];
        const n = Math.min(out.length - i, chunk.length - this.offset);
        out.set(chunk.subarray(this.offset, this.offset + n), i);
        i += n; this.offset += n; this.queued -= n;
        if (this.offset >= chunk.length) { this.queue.shift(); this.offset = 0; }
      }
      if (i < out.length) this.primed = false;
    }
    if ((++this.ticks & 3) === 0) this.port.postMessage(this.queued);
    return true;
  }
}
registerProcessor("nes-audio", NesAudio);
`;

const audio = {
  ctx: null, node: null, ready: false, failed: false,
  chunk: new Float32Array(512), fill: 0,
  reportedQueue: 0, sentSinceReport: 0,
  prevInput: 0, prevOutput: 0,

  // Must be called from a user gesture (the Play button) or the browser keeps the context suspended.
  start() {
    if (this.failed) return;
    if (this.ctx) { if (this.ctx.state === "suspended") this.ctx.resume(); return; }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) { this.failed = true; return; }
    try {
      this.ctx = new Ctx({ latencyHint: "interactive" });
    } catch (e) { this.failed = true; return; }
    if (!this.ctx.audioWorklet) { this.failed = true; return; }
    const rate = this.ctx.sampleRate;
    const target = Math.round(rate * 0.07);
    nes.apu.setSampleRate(rate);
    nes.apu.targetQueueSamples = target;
    nes.apu.getQueuedSamples = () => (this.ready ? this.reportedQueue + this.sentSinceReport + this.fill : -1);
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
    this.ctx.audioWorklet.addModule(url).then(() => {
      this.node = new AudioWorkletNode(this.ctx, "nes-audio", {
        numberOfInputs: 0, outputChannelCount: [1],
        processorOptions: { primeAt: Math.round(target * 0.75), maxQueued: Math.round(rate * 0.35) }
      });
      this.node.port.onmessage = (e) => { this.reportedQueue = e.data; this.sentSinceReport = 0; };
      this.node.connect(this.ctx.destination);
      this.ready = true;
    }).catch(() => { this.failed = true; });
  },

  // Receives the APU's raw non-negative mixer output. A one-pole high-pass mirrors the RC coupling
  // that turns the NES DAC's positive-only output into a waveform centered on zero.
  push(sample) {
    const filtered = sample - this.prevInput + 0.996 * this.prevOutput;
    this.prevInput = sample;
    this.prevOutput = filtered;
    if (!this.ready) return;
    let out = filtered * 2.0;
    if (out > 1) out = 1; else if (out < -1) out = -1;
    this.chunk[this.fill++] = out;
    if (this.fill === this.chunk.length) this.send();
  },

  send() {
    if (!this.ready || this.fill === 0) { this.fill = 0; return; }
    const data = this.chunk.slice(0, this.fill);
    this.sentSinceReport += this.fill;
    this.fill = 0;
    this.node.port.postMessage(data, [data.buffer]);
  },

  // Discards everything queued, so a backlog can't keep playing after Pause.
  flush() {
    this.fill = 0;
    this.sentSinceReport = 0;
    this.reportedQueue = 0;
    if (this.ready) this.node.port.postMessage("flush");
  }
};
const audioSink = (sample) => audio.push(sample);

// ---------------------------------------------------------------------------------------------
// Frame values
// ---------------------------------------------------------------------------------------------
// mul picks the controller: 1 for controller 1 (bits 0-7), 2^32 for controller 2 (bits 32-39).
function hasBit(value, bit, mul) { return ((Math.floor(value / mul) % 256) & bit) !== 0; }
function withBit(value, bit, mul, on) {
  if (hasBit(value, bit, mul) === on) return value;
  return on ? value + bit * mul : value - bit * mul;
}

// Light gun fields. A coordinate of -1 means blank (pointing off screen).
function zapperX(value) { return (((value % TWO_POW_32) >>> 8) & 0x1FF) - 1; }
function zapperY(value) { return (((value % TWO_POW_32) >>> 17) & 0x1FF) - 1; }
function zapperTrigger(value) { return (((value % TWO_POW_32) >>> 26) & 1) !== 0; }
function withZapper(value, x, y, trigger) {
  const hi = Math.floor(value / TWO_POW_32);
  let lo = value % TWO_POW_32;
  lo = ((lo & ~ZAPPER_MASK) | ((x + 1) << 8) | ((y + 1) << 17) | (trigger ? (1 << 26) : 0)) >>> 0;
  return hi * TWO_POW_32 + lo;
}
// What a Light gun cell shows: blank when the gun isn't shooting.
function gunText(value) {
  const x = zapperX(value), y = zapperY(value), trigger = zapperTrigger(value);
  if (x >= 0 && y >= 0) return "x: " + x + " y: " + y + (trigger ? "" : " (aim)");
  return trigger ? "fire (off screen)" : "";
}

// Applies one movie frame to the hardware: a recorded Reset / Power press first (it lands on the
// frame boundary), then both controllers' bits and, when a light gun is plugged in, where it
// points and whether its trigger is pulled.
function applyTasInput(value) {
  const hi = Math.floor(value / TWO_POW_32);
  if ((hi & POWER_BIT_HI) !== 0) nes.bus.hardReset();
  else if ((hi & RESET_BIT_HI) !== 0) nes.bus.reset();
  nes.bus.setController1(value % 256);
  nes.bus.setController2(config.enableP2 ? ((hi >> P2_SHIFT_HI) & 0xFF) : 0);
  if (nes.bus.zapperAttached()) nes.zapper.setState(zapperX(value), zapperY(value), zapperTrigger(value));
}

// ---------------------------------------------------------------------------------------------
// Greenzone savestates
// ---------------------------------------------------------------------------------------------
function estimateStateBytes(obj) {
  let bytes = 0;
  const stack = [obj];
  while (stack.length > 0) {
    const o = stack.pop();
    if (o === null || typeof o !== "object") { bytes += 8; continue; }
    if (ArrayBuffer.isView(o)) { bytes += o.byteLength + 128; continue; }
    bytes += 48;
    if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) stack.push(o[i]); continue; }
    for (const key in o) { bytes += 16; stack.push(o[key]); }
  }
  return bytes;
}

// Captures a savestate for `executedCount` frames if it's on the grid and not cached yet.
// The CPU must be between instructions to be saved, and a frame doesn't end on an instruction
// boundary, so every frame is first clocked forward the few cycles that takes.
function captureCheckpoint(executedCount) {
  nes.runToInstructionBoundary();
  if (executedCount <= 1) return; // position 1 (row 0 only) is free via power-on
  if (executedCount % checkpointInterval !== 0) return;
  if (checkpoints.has(executedCount)) return;
  const state = nes.snapshot();
  checkpoints.set(executedCount, state);
  if (executedCount > checkpointMaxKey) checkpointMaxKey = executedCount;
  if (checkpointBytes === 0) checkpointBytes = estimateStateBytes(state);
  // Very long movies: keep memory bounded by halving the savestate density.
  if (checkpoints.size * checkpointBytes > CHECKPOINT_BUDGET_BYTES) {
    checkpointInterval *= 2;
    for (const key of Array.from(checkpoints.keys())) {
      if (key % checkpointInterval !== 0) checkpoints.delete(key);
    }
  }
}

// Drops savestates past newFrontier (one at exactly newFrontier is still valid).
function invalidateCheckpointsFrom(newFrontier) {
  for (let key = checkpointMaxKey; key > newFrontier; key--) checkpoints.delete(key);
  if (checkpointMaxKey > newFrontier) checkpointMaxKey = Math.max(newFrontier, 0);
}

function clearCheckpoints() {
  checkpoints.clear();
  checkpointInterval = 1;
  checkpointMaxKey = 0;
  checkpointBytes = 0;
}

// Newest savestate at or before `count` executed frames, or 0 if there is none.
function floorCheckpoint(count) {
  let key = Math.min(count, checkpointMaxKey);
  key -= key % checkpointInterval;
  for (; key >= 2; key -= checkpointInterval) {
    if (checkpoints.has(key)) return key;
  }
  return 0;
}

// Shrinks the validated region after an edit, like FCEUX/BizHawk greenzone invalidation.
function shrinkFrontier(newFrontier) {
  if (newFrontier < validFrontier) {
    validFrontier = newFrontier;
    invalidateCheckpointsFrom(validFrontier);
  }
  if (emuFrame > validFrontier) emuValid = false;
}

// ---------------------------------------------------------------------------------------------
// Emulation: stepping and seeking
// ---------------------------------------------------------------------------------------------
// Runs the next movie frame against the live state.
function stepFrame() {
  const row = emuFrame;
  const value = row - 1 < inputs.length ? inputs[row - 1] : 0;
  applyTasInput(value);
  nes.runFrame();
  // Whether the controllers were strobed this frame, for lag-frame coloring.
  strobed[row] = nes.bus.consumeStrobedThisFrame();
  emuFrame++;
  if (emuFrame > validFrontier) validFrontier = emuFrame;
  captureCheckpoint(emuFrame);
}

function blankScreen() {
  nes.ppu.framebuffer.fill(0xFF000000);
}

function powerOn() {
  nes.bus.hardReset();
  blankScreen();
  emuFrame = 1;
  emuValid = true;
  if (validFrontier < 1) validFrontier = 1;
}

// Brings the live emulator state to the playhead, working for at most budgetMs. Forward moves
// continue from the live state when it is still valid; otherwise the nearest savestate is restored
// and the rest replayed (a full power-on replay if there is none). Returns true once caught up.
function pump(budgetMs) {
  if (!nes.romLoaded()) return true;
  const target = playhead;
  if (emuValid && emuFrame === target) return true;
  const deadline = performance.now() + budgetMs;

  // The screen isn't part of a savestate, so always restore to at least one frame before the
  // target and let that last frame redraw it.
  const key = floorCheckpoint(target - 1);
  if (!emuValid || emuFrame > target) {
    if (key >= 2) {
      nes.restore(checkpoints.get(key));
      emuFrame = key;
      emuValid = true;
    } else {
      powerOn();
    }
  } else if (key > emuFrame) {
    // Jumping far ahead inside the greenzone: skip straight to the closest savestate.
    nes.restore(checkpoints.get(key));
    emuFrame = key;
  }

  while (emuFrame < target) {
    stepFrame();
    if (performance.now() >= deadline) break;
  }
  return emuFrame === target;
}

// ---------------------------------------------------------------------------------------------
// The work loop: Play runs frames in real time, seeks are spread over animation frames so a
// long replay never freezes the page.
// ---------------------------------------------------------------------------------------------
let rafId = 0;
let lastTick = 0;
let frameDebt = 0;

function requestWork() {
  if (rafId === 0) rafId = requestAnimationFrame(tick);
}

function tick(now) {
  rafId = 0;
  if (!nes.romLoaded()) return;
  if (playing) {
    if (!(emuValid && emuFrame === playhead)) {
      // An edit or jump happened mid-play: catch up silently first.
      pump(WORK_SLICE_MS);
      lastTick = now;
      frameDebt = 0;
    } else {
      frameDebt += (now - lastTick) / FRAME_MS;
      lastTick = now;
      // Cap how many frames run in one go after a stall, so a backlog doesn't burst through.
      if (frameDebt > 3) frameDebt = 3;
      while (frameDebt >= 1) {
        tasAdvanceOneFrame();
        frameDebt -= 1;
      }
    }
    syncSelection();
    refresh();
    requestWork();
  } else {
    const done = pump(WORK_SLICE_MS);
    refresh();
    if (!done) requestWork();
  }
}

// Runs one more movie frame with sound, appending a blank frame first if playback runs off the
// recorded end - lets the timeline grow as you play.
function tasAdvanceOneFrame() {
  if (playhead >= inputs.length) inputs.push(0);
  nes.apu.audioSink = audioSink;
  stepFrame();
  nes.apu.audioSink = null;
  audio.send();
  playhead = emuFrame;
}

function setPlaying(value) {
  if (value && !nes.romLoaded()) return;
  playing = value;
  playButton.textContent = playing ? "Pause" : "Play";
  playButton.classList.toggle("active", playing);
  if (playing) {
    audio.start();
    lastTick = performance.now();
    frameDebt = 0;
    requestWork();
  } else {
    audio.flush();
  }
  refresh();
}

// Moves the playhead to right after frame targetFrame-1.
function seekToFrame(targetFrame) {
  playhead = Math.max(1, Math.min(targetFrame, inputs.length));
  syncSelection();
  if (!playing) {
    const done = pump(WORK_SLICE_MS);
    if (!done) requestWork();
  }
  refresh();
}

// ---------------------------------------------------------------------------------------------
// Editing the movie
// ---------------------------------------------------------------------------------------------
// Replaces a frame's value. A press on row `row` isn't read until frame row+1, so this
// invalidates frame row+1 onward without deleting anything or moving the playhead.
function setFrameValue(row, value) {
  if (inputs[row] === value) return;
  inputs[row] = value;
  dirty = true;
  shrinkFrontier(row + 1);
}

function editFrameInput(row, bit, mul, on) {
  setFrameValue(row, withBit(inputs[row], bit, mul, on));
}

// Lowest highlighted row, or -1 for none.
function selectionAnchor() { return selStart; }

function selectedRows() {
  const rows = [];
  if (selStart < 0) return rows;
  for (let r = selStart; r <= selEnd && r < inputs.length; r++) rows.push(r);
  return rows;
}

// Splices `frames` into the movie at insertPos, pushing existing frames forward.
function insertFramesAt(insertPos, frames) {
  if (frames.length === 0) return;
  inputs = inputs.slice(0, insertPos).concat(frames, inputs.slice(insertPos));
  dirty = true;
  // Frame indices at/after insertPos now refer to different content, so invalidate from there.
  shrinkFrontier(insertPos);
  // If the playhead was already past the insertion point, replay from there.
  if (insertPos < playhead) seekToFrame(insertPos);
  else { syncSelection(); refresh(); }
}

function insertBlankFramesAt(insertPos, count) {
  const blanks = new Array(count).fill(0);
  insertFramesAt(insertPos, blanks);
}

// Inserts blank frames after the selected row (or at the end).
function insertTasFrames() {
  const answer = window.prompt("Number of blank frames to insert:", "1");
  if (answer === null) return;
  const count = parseInt(answer.trim(), 10);
  if (!Number.isFinite(count) || count <= 0) return;
  if (count > 1000000) { showMessage("That's too many frames to insert at once.", true); return; }
  const selected = selectionAnchor();
  insertBlankFramesAt(selected >= 0 ? selected + 1 : inputs.length, count);
}

function insertOneTasFrame() {
  const selected = selectionAnchor();
  insertBlankFramesAt(selected >= 0 ? selected + 1 : inputs.length, 1);
}

// Deletes every highlighted frame, pulling later frames back to fill the gap.
function deleteSelectedTasFrames() {
  const rows = selectedRows();
  if (rows.length === 0) return;
  inputs.splice(rows[0], rows.length);
  // Row 0 (power-on) must always exist - deleting everything leaves one blank frame.
  if (inputs.length === 0) inputs.push(0);
  dirty = true;

  // Row rows[0] onward now holds different content, which invalidates everything past
  // position rows[0]+1; the playhead also can't sit past the new end of the movie.
  const cut = Math.min(rows[0] + 1, inputs.length);
  if (cut < validFrontier) validFrontier = cut;
  invalidateCheckpointsFrom(cut);
  if (strobed.length > cut) strobed.length = cut;
  if (emuFrame > validFrontier) emuValid = false;

  if (playhead > cut) seekToFrame(cut);
  else { syncSelection(); refresh(); }
}

// Snapshots the value of every highlighted frame into the clipboard.
function copySelectedTasFrames() {
  const rows = selectedRows();
  if (rows.length === 0) return;
  clipboard = rows.map((r) => inputs[r]);
  showMessage("Copied " + rows.length + (rows.length === 1 ? " frame." : " frames."));
}

// Paste (overwrite): replaces frames from the anchor with the clipboard contents, extending the
// movie if needed. Paste Insert: splices the clipboard frames in at the anchor.
function pasteTasFrames(insert) {
  if (clipboard === null || clipboard.length === 0) return;
  const anchor = selectionAnchor();
  const pos = anchor >= 0 ? anchor : inputs.length;

  if (insert) {
    insertFramesAt(pos, clipboard.slice());
    return;
  }

  for (let i = 0; i < clipboard.length; i++) {
    const index = pos + i;
    if (index < inputs.length) inputs[index] = clipboard[i];
    else inputs.push(clipboard[i]);
  }
  dirty = true;
  shrinkFrontier(pos);
  if (pos < playhead) seekToFrame(pos);
  else { syncSelection(); refresh(); }
}

// Toggles one button across the highlighted frames: clears it if all have it set, else sets all.
function toggleInputOnSelection(bit, mul) {
  const rows = selectedRows();
  if (rows.length === 0) return;
  const allSet = rows.every((r) => hasBit(inputs[r], bit, mul));
  for (const r of rows) editFrameInput(r, bit, mul, !allSet);
  refresh();
}

// ---------------------------------------------------------------------------------------------
// Projects: new / load / save
// ---------------------------------------------------------------------------------------------
function resetMovie(newInputs) {
  setPlaying(false);
  cancelAim();
  inputs = newInputs.length > 0 ? newInputs : [0]; // row 0 (power-on) must always exist
  strobed = [false];                               // row 0 is never polled - nothing has booted yet
  validFrontier = 1;
  playhead = 1;
  clearCheckpoints();
  powerOn();
  dirty = false;
  scrollEl.scrollTop = 0;
  syncSelection();
  refresh();
}

function confirmDiscard(what) {
  if (!dirty) return true;
  return window.confirm("You have unsaved TAS inputs. " + what + " will discard them. Continue?");
}

function loadRomBytes(bytes, name) {
  try {
    const cart = nes.loadRom(bytes);
    romName = name;
    romLabel.textContent = name + "  -  " + cart.getBoardName();
    romLabel.title = cart.describeHeader();
  } catch (e) {
    showMessage("Failed to load ROM: " + e.message, true);
    return false;
  }
  tasWindow.classList.remove("disabled");
  for (const el of document.querySelectorAll("[data-needs-rom]")) el.disabled = false;
  screenHint.style.display = "none";
  resetMovie([0]);
  showMessage("Loaded " + name + ". Click the button columns to add inputs, then press Play.");
  return true;
}

// The desktop emulator's .tas format: one decimal value per line, with optional "#port1=Zapper"
// style header lines saying what was plugged into each port.
function parseTasText(text) {
  const values = [];
  let port1 = null, port2 = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "") continue;
    if (line.startsWith("#")) {
      const lower = line.substring(1).trim().toLowerCase();
      if (lower.startsWith("port1=")) port1 = lower.endsWith("zapper") ? "zapper" : "controller";
      else if (lower.startsWith("port2=")) port2 = lower.endsWith("zapper") ? "zapper" : "controller";
      continue;
    }
    if (!/^\d+$/.test(line)) throw new Error("line " + (i + 1) + " is not a frame value (\"" + line.substring(0, 20) + "\")");
    const value = Number(line);
    if (!Number.isSafeInteger(value)) throw new Error("line " + (i + 1) + " is out of range");
    values.push(value);
  }
  return { values, port1, port2 };
}

function loadTasText(text, name) {
  let parsed;
  try {
    parsed = parseTasText(text);
  } catch (e) {
    showMessage("Failed to load TAS: " + e.message, true);
    return;
  }
  // The movie says what it was recorded with; a file without port lines keeps the current setup.
  // Port 2 is switched on when the movie uses it, so no input plays back unseen.
  const usesP2 = parsed.values.some((v) => Math.floor(v / TWO_POW_32) % 256 !== 0);
  const port1 = parsed.port1 !== null ? parsed.port1 : config.port1;
  const port2 = parsed.port2 !== null ? parsed.port2 : config.port2;
  const enableP2 = config.enableP2 || usesP2 || parsed.port2 === "zapper";
  resetMovie(parsed.values);
  setPortConfig(port1, port2, enableP2);
  showMessage("Loaded " + name + " (" + inputs.length + " frames).");
}

function tasFileText() {
  // Port devices ride along so a light gun movie replays with the gun on the same port.
  const port1 = config.port1 === "zapper" ? "Zapper" : "Controller";
  const port2 = config.enableP2 && config.port2 === "zapper" ? "Zapper" : "Controller";
  return "#port1=" + port1 + "\n#port2=" + port2 + "\n" + inputs.join("\n") + "\n";
}

async function saveTas() {
  const base = (romName.replace(/\.[^.]*$/, "") || "movie") + ".tas";
  const text = tasFileText();
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: base,
        types: [{ description: "TAS files", accept: { "text/plain": [".tas"] } }]
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      dirty = false;
      showMessage("Saved " + handle.name + ".");
      return;
    } catch (e) {
      if (e && e.name === "AbortError") return; // cancelled
      // fall through to a plain download
    }
  }
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = base;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  dirty = false;
  showMessage("Saved " + base + " to your downloads.");
}

// ---------------------------------------------------------------------------------------------
// Drawing: the screen and the timeline
// ---------------------------------------------------------------------------------------------
function presentScreen() {
  screenPixels.set(nes.ppu.framebuffer);
  screenCtx.putImageData(screenImage, 0, 0);
}

// Shows where the selected row's light gun is pointing, as a small crosshair over the screen.
function updateAimMarker() {
  const row = playhead - 1;
  let shown = false;
  if (nes.romLoaded() && nes.bus.zapperAttached() && row >= 0 && row < inputs.length) {
    const x = zapperX(inputs[row]), y = zapperY(inputs[row]);
    if (x >= 0 && y >= 0) {
      aimMarker.style.left = ((x + 0.5) / 256 * 100) + "%";
      aimMarker.style.top = ((y + 0.5) / 240 * 100) + "%";
      aimMarker.classList.toggle("fire", zapperTrigger(inputs[row]));
      shown = true;
    }
  }
  aimMarker.style.display = shown ? "block" : "none";
}

// The timeline only ever builds the rows that are on screen, so a movie can be any length.
let rowPool = [];

function makeRow() {
  const el = document.createElement("div");
  el.className = "tas-row";
  const cells = [];
  let gunCell = null;
  for (const col of columns) {
    const cell = document.createElement("div");
    cell.className = col.cls;
    el.appendChild(cell);
    cells.push(cell);
    if (col.kind === "gun") gunCell = cell;
  }
  rowsEl.appendChild(el);
  return { el, cells, gunCell, row: -2, value: -1, cls: "", aim: false };
}

// Unemulated rows (>= validFrontier) are plain; otherwise colored by whether an input on this
// row would be read. Row R's input isn't polled until frame R+1 strobes, so this checks R+1.
// (A light gun is read without a strobe, so with one plugged in "red" only means the
// controller wasn't polled.)
function rowColorClass(row) {
  if (row >= validFrontier) return "un";
  return strobed[row + 1] === true ? "ok" : "lag";
}

function renderRows() {
  const total = inputs.length;
  const height = total * ROW_HEIGHT;
  if (spacerEl.style.height !== height + "px") spacerEl.style.height = height + "px";

  const viewHeight = scrollEl.clientHeight;
  const first = Math.max(0, Math.floor(scrollEl.scrollTop / ROW_HEIGHT));
  const visible = Math.ceil(viewHeight / ROW_HEIGHT) + 1;
  while (rowPool.length < visible) rowPool.push(makeRow());
  rowsEl.style.transform = "translateY(" + (first * ROW_HEIGHT) + "px)";

  const playheadRow = playhead - 1;
  for (let i = 0; i < rowPool.length; i++) {
    const slot = rowPool[i];
    const row = first + i;
    if (i >= visible || row >= total) {
      if (slot.row !== -1) { slot.el.style.display = "none"; slot.row = -1; }
      continue;
    }
    let cls = "tas-row " + rowColorClass(row);
    if (row >= selStart && row <= selEnd) cls += " sel";
    if (row === playheadRow) cls += " playhead";
    if (slot.cls !== cls) { slot.el.className = cls; slot.cls = cls; }
    if (slot.row === -1) slot.el.style.display = "";
    if (slot.row !== row) {
      slot.cells[0].textContent = row;
      slot.row = row;
      slot.value = -1;
    }
    const value = inputs[row];
    if (slot.value !== value) {
      for (let c = 1; c < columns.length; c++) {
        const col = columns[c];
        slot.cells[c].textContent = col.kind === "gun" ? gunText(value) : (hasBit(value, col.bit, col.mul) ? col.letter : "");
      }
      slot.value = value;
    }
    const aim = aimRows !== null && row >= aimRows[0] && row <= aimRows[1];
    if (slot.aim !== aim) {
      if (slot.gunCell !== null) slot.gunCell.classList.toggle("aimtarget", aim);
      slot.aim = aim;
    }
  }
}

function updateStatus() {
  if (!nes.romLoaded()) { statusEl.textContent = "No ROM loaded"; return; }
  let text = "Frame " + (playhead - 1) + " / " + (inputs.length - 1);
  if (!playing && !(emuValid && emuFrame === playhead) && rafId !== 0) {
    text += "   -   seeking... (" + Math.max(0, emuFrame - 1) + ")";
  }
  statusEl.textContent = text;
}

function refresh() {
  presentScreen();
  renderRows();
  updateStatus();
  updateAimMarker();
  renderMemory();
}

function ensureRowVisible(row) {
  const top = row * ROW_HEIGHT;
  const viewHeight = scrollEl.clientHeight;
  if (top < scrollEl.scrollTop) scrollEl.scrollTop = top;
  else if (top + ROW_HEIGHT > scrollEl.scrollTop + viewHeight) scrollEl.scrollTop = top + ROW_HEIGHT - viewHeight;
}

// Selects the playhead's row and scrolls it into view.
function syncSelection() {
  const row = playhead - 1;
  if (row >= 0 && row < inputs.length) {
    selStart = selEnd = row;
    spacerEl.style.height = (inputs.length * ROW_HEIGHT) + "px";
    ensureRowVisible(row);
  } else {
    selStart = selEnd = -1;
  }
}

function setSelection(a, b) {
  selStart = Math.min(a, b);
  selEnd = Math.max(a, b);
}

// ---------------------------------------------------------------------------------------------
// Timeline columns. They follow what is plugged into the ports: a controller on port 1 shows
// eight button columns, a light gun on either port shows one wide "Light gun" column, and with
// "Enable P2" ticked a controller on port 2 adds eight more.
// ---------------------------------------------------------------------------------------------
function buildColumns() {
  const cols = [{ kind: "frame", name: "Frame", width: FRAME_COL_WIDTH, cls: "tas-cell tas-frame" }];
  const gun1 = config.port1 === "zapper";
  const gun2 = config.enableP2 && config.port2 === "zapper";
  if (!gun1) {
    for (let i = 0; i < BUTTON_BITS.length; i++) {
      cols.push({ kind: "btn", name: BUTTON_NAMES[i], letter: BUTTON_NAMES[i], label: BUTTON_LABELS[i],
        bit: BUTTON_BITS[i], mul: 1, width: BUTTON_COL_WIDTH, cls: "tas-cell" });
    }
  }
  if (gun1 || gun2) {
    cols.push({ kind: "gun", name: "Light gun", width: GUN_COL_WIDTH, cls: "tas-cell tas-gun" });
  }
  if (config.enableP2 && !gun2) {
    for (let i = 0; i < BUTTON_BITS.length; i++) {
      cols.push({ kind: "btn", name: "2" + BUTTON_NAMES[i], letter: BUTTON_NAMES[i], label: "P2 " + BUTTON_LABELS[i],
        bit: BUTTON_BITS[i], mul: TWO_POW_32, width: BUTTON_COL_WIDTH, cls: "tas-cell tas-p2" + (i === 0 ? " tas-p2first" : "") });
    }
  }
  let x = 0;
  for (const col of cols) { col.x = x; x += col.width; }
  columns = cols;
  gridWidth = x;
}

// Rebuilds the header and the row pool after the column set changed.
function rebuildTimeline() {
  buildColumns();
  headEl.textContent = "";
  for (const col of columns) {
    const cell = document.createElement("div");
    cell.className = col.cls;
    cell.textContent = col.name;
    headEl.appendChild(cell);
  }
  rowsEl.textContent = "";
  rowPool = [];
  layoutTimeline();
  renderRows();
}

// The header row sits outside the scrolling list, so it has to leave room for the scrollbar.
function layoutTimeline() {
  const scrollbar = scrollEl.offsetWidth - scrollEl.clientWidth;
  headEl.style.width = (gridWidth + scrollbar) + "px";
  scrollEl.style.width = (gridWidth + scrollbar) + "px";
  tasWindow.style.width = (gridWidth + scrollbar + 4) + "px"; // + the window's own border
}

// ---------------------------------------------------------------------------------------------
// Controller setup: what is plugged into each port
// ---------------------------------------------------------------------------------------------
function applyPortConfig() {
  nes.bus.setZapperOnPort(1, config.port1 === "zapper");
  nes.bus.setZapperOnPort(2, config.enableP2 && config.port2 === "zapper");
}

function syncConfigControls() {
  port1Select.value = config.port1;
  port2Select.value = config.port2;
  enableP2Box.checked = config.enableP2;
  port2Select.disabled = !config.enableP2;
}

// Different devices mean a different game from frame 0, so everything already emulated is
// thrown away and the movie is replayed up to the playhead. The inputs themselves are kept.
function setPortConfig(port1, port2, enableP2) {
  if (config.port1 === port1 && config.port2 === port2 && config.enableP2 === enableP2) { syncConfigControls(); return; }
  config.port1 = port1;
  config.port2 = port2;
  config.enableP2 = enableP2;
  syncConfigControls();
  cancelAim();
  applyPortConfig();
  rebuildTimeline();
  if (!nes.romLoaded()) return;
  validFrontier = 1;
  strobed = [false];
  clearCheckpoints();
  emuValid = false;
  seekToFrame(playhead);
  if (!playing && !(emuValid && emuFrame === playhead)) requestWork();
}

// ---------------------------------------------------------------------------------------------
// Light gun: click a cell in the "Light gun" column, then click the game screen. That frame's
// gun points at the clicked pixel with the trigger pulled. A blank cell means the gun isn't
// shooting (it points away from the screen).
// ---------------------------------------------------------------------------------------------
// Rows waiting for a click on the screen (inclusive range), or null.
let aimRows = null;
// False while the range is still being dragged out in the column.
let aimArmed = false;

function armAim(first, last) {
  aimRows = [Math.min(first, last), Math.max(first, last)];
  aimArmed = true;
  screenWrap.classList.add("aiming");
  const count = aimRows[1] - aimRows[0] + 1;
  showMessage("Now click on the game screen where the light gun should point and fire"
    + (count > 1 ? " for these " + count + " frames" : "") + ". (Esc cancels.)");
  renderRows();
}

function cancelAim() {
  if (aimRows === null) return;
  const wasArmed = aimArmed;
  aimRows = null;
  aimArmed = false;
  screenWrap.classList.remove("aiming");
  if (wasArmed) showMessage("");
  renderRows();
}

// Converts a click on the (scaled) canvas to NES pixel coordinates.
function screenPointToNes(clientX, clientY) {
  const rect = screenCanvas.getBoundingClientRect();
  const x = Math.floor((clientX - rect.left) * 256 / rect.width);
  const y = Math.floor((clientY - rect.top) * 240 / rect.height);
  return { x: Math.max(0, Math.min(255, x)), y: Math.max(0, Math.min(239, y)) };
}

function setGunOnRows(first, last, x, y) {
  last = Math.min(last, inputs.length - 1);
  for (let r = first; r <= last; r++) setFrameValue(r, withZapper(inputs[r], x, y, true));
}

function clearGunOnSelection() {
  for (const r of selectedRows()) setFrameValue(r, withZapper(inputs[r], -1, -1, false));
  refresh();
}

screenWrap.addEventListener("mousedown", (e) => {
  if (e.button !== 0 || aimRows === null || !aimArmed) return;
  e.preventDefault();
  const p = screenPointToNes(e.clientX, e.clientY);
  const rows = aimRows;
  setGunOnRows(rows[0], rows[1], p.x, p.y);
  cancelAim();
  showMessage("Light gun set to x: " + p.x + " y: " + p.y + (rows[1] > rows[0] ? " on frames " + rows[0] + "-" + rows[1] + "." : " on frame " + rows[0] + "."));
  refresh();
});

// ---------------------------------------------------------------------------------------------
// Mouse: scrubbing, painting inputs, highlighting, context menu
// ---------------------------------------------------------------------------------------------
// Left drag on Frame# scrubs the playhead. Left press on a button cell toggles it, and dragging
// "paints" that value down the column. Left press (or drag) in the Light gun column picks the
// frames to aim. Right drag (or Shift + left drag) highlights a range without moving the
// playhead; releasing the right button opens the menu.
const DRAG_NONE = 0, DRAG_SCRUB = 1, DRAG_PAINT = 2, DRAG_RANGE = 3, DRAG_GUN = 4;
let dragMode = DRAG_NONE;
let dragButton = 0;
let paintBit = 0, paintMul = 1, paintValue = false, paintLastRow = -1;
let rangeAnchor = -1;
let rangePendingRow = -1; // right-press inside an existing highlight: only restart it if dragged
let gunAnchor = -1;
let rightPressOnGun = false;
let lastMouseY = 0;
let autoScrollTimer = 0;

// Returns the row under the pointer (-1 if none) and its column object (null if none).
function pointToCell(clientX, clientY) {
  const rect = scrollEl.getBoundingClientRect();
  const x = clientX - rect.left + scrollEl.scrollLeft;
  const y = clientY - rect.top + scrollEl.scrollTop;
  let row = Math.floor(y / ROW_HEIGHT);
  if (row < 0 || row >= inputs.length) row = -1;
  let col = null;
  for (const c of columns) {
    if (x >= c.x && x < c.x + c.width) { col = c; break; }
  }
  return { row, col };
}

function clampedRowAt(clientY) {
  const rect = scrollEl.getBoundingClientRect();
  const row = Math.floor((clientY - rect.top + scrollEl.scrollTop) / ROW_HEIGHT);
  return Math.max(0, Math.min(row, inputs.length - 1));
}

// Stamps paintValue onto every row between the last painted row and `row` (inclusive).
function paintTasRow(row) {
  row = Math.max(0, Math.min(row, inputs.length - 1));
  if (row === paintLastRow) return;
  const step = row > paintLastRow ? 1 : -1;
  for (let r = paintLastRow + step; ; r += step) {
    editFrameInput(r, paintBit, paintMul, paintValue);
    if (r === row) break;
  }
  paintLastRow = row;
}

function handleDragMove() {
  if (dragMode === DRAG_NONE) return;
  const row = clampedRowAt(lastMouseY);
  if (dragMode === DRAG_SCRUB) {
    if (!playing && row + 1 !== playhead) seekToFrame(row + 1);
  } else if (dragMode === DRAG_PAINT) {
    paintTasRow(row);
    refresh();
  } else if (dragMode === DRAG_RANGE) {
    if (rangePendingRow >= 0) {
      if (row === rangePendingRow) return;
      rangeAnchor = rangePendingRow;
      rangePendingRow = -1;
    }
    setSelection(rangeAnchor, row);
    renderRows();
  } else if (dragMode === DRAG_GUN) {
    aimRows = [Math.min(gunAnchor, row), Math.max(gunAnchor, row)];
    renderRows();
  }
}

function startDrag(mode, button) {
  dragMode = mode;
  dragButton = button;
  if (autoScrollTimer === 0) {
    // Keeps a drag going past the top/bottom edge of the list.
    autoScrollTimer = setInterval(() => {
      const rect = scrollEl.getBoundingClientRect();
      if (lastMouseY < rect.top) scrollEl.scrollTop -= ROW_HEIGHT * 2;
      else if (lastMouseY > rect.bottom) scrollEl.scrollTop += ROW_HEIGHT * 2;
      else return;
      handleDragMove();
    }, 40);
  }
}

function endDrag() {
  dragMode = DRAG_NONE;
  paintLastRow = -1;
  rangePendingRow = -1;
  if (autoScrollTimer !== 0) { clearInterval(autoScrollTimer); autoScrollTimer = 0; }
}

scrollEl.addEventListener("mousedown", (e) => {
  if (!nes.romLoaded()) return;
  closeMenu();
  // Clicks on the scrollbar itself aren't clicks on the grid.
  if (e.offsetX >= scrollEl.clientWidth && e.target === scrollEl) return;
  scrollEl.focus({ preventScroll: true });
  lastMouseY = e.clientY;
  const { row, col } = pointToCell(e.clientX, e.clientY);

  if (e.button === 2) {
    e.preventDefault();
    rightPressOnGun = col !== null && col.kind === "gun" && row >= 0;
    // Below the last row: nothing to highlight, but releasing still opens the menu.
    if (row < 0) { dragMode = DRAG_NONE; dragButton = 2; return; }
    if (selEnd > selStart && row >= selStart && row <= selEnd) {
      // Right-clicking inside a highlighted group keeps it, so the whole group can be acted on.
      rangePendingRow = row;
      rangeAnchor = row;
    } else {
      rangePendingRow = -1;
      rangeAnchor = row;
      setSelection(row, row);
    }
    startDrag(DRAG_RANGE, 2);
    renderRows();
    return;
  }
  if (e.button !== 0 || row < 0 || col === null) return;
  e.preventDefault();

  if (col.kind === "frame") {
    if (e.shiftKey) {
      rangeAnchor = selStart >= 0 ? (row < selStart ? selEnd : selStart) : row;
      rangePendingRow = -1;
      setSelection(rangeAnchor, row);
      startDrag(DRAG_RANGE, 0);
      renderRows();
    } else if (!playing) {
      startDrag(DRAG_SCRUB, 0);
      seekToFrame(row + 1);
      // Clicking the row you're already on still re-runs it if an edit made it stale.
      if (!(emuValid && emuFrame === playhead)) requestWork();
    }
  } else if (col.kind === "btn") {
    paintBit = col.bit;
    paintMul = col.mul;
    paintValue = !hasBit(inputs[row], paintBit, paintMul);
    paintLastRow = row;
    editFrameInput(row, paintBit, paintMul, paintValue);
    startDrag(DRAG_PAINT, 0);
    refresh();
  } else if (col.kind === "gun") {
    // Pick the frame (drag for several); the click on the screen comes next.
    gunAnchor = row;
    aimRows = [row, row];
    aimArmed = false;
    startDrag(DRAG_GUN, 0);
    renderRows();
  }
});

window.addEventListener("mousemove", (e) => {
  if (dragMode === DRAG_NONE) return;
  lastMouseY = e.clientY;
  handleDragMove();
});

window.addEventListener("mouseup", (e) => {
  if (dragMode === DRAG_NONE && !(e.button === 2 && dragButton === 2)) return;
  if (e.button !== dragButton) return;
  const mode = dragMode;
  const wasRightDrag = e.button === 2;
  endDrag();
  dragButton = 0;
  if (mode === DRAG_GUN && aimRows !== null) {
    let first = aimRows[0], last = aimRows[1];
    // A plain click inside a highlighted group aims the whole group at once.
    if (first === last && selEnd > selStart && first >= selStart && first <= selEnd) { first = selStart; last = selEnd; }
    armAim(first, last);
  }
  if (wasRightDrag && nes.romLoaded()) showContextMenu(e.clientX, e.clientY, rightPressOnGun);
});

// The browser's own menu would cover ours.
tasWindow.addEventListener("contextmenu", (e) => e.preventDefault());

// Lets scrubbing/painting continue via the scroll wheel while the mouse is held down.
scrollEl.addEventListener("scroll", () => {
  if (dragMode !== DRAG_NONE) handleDragMove();
  renderRows();
});

window.addEventListener("resize", () => { layoutTimeline(); renderRows(); renderMemory(); });

// ---------------------------------------------------------------------------------------------
// Menus
// ---------------------------------------------------------------------------------------------
let openMenu = null;

function closeMenu() {
  if (openMenu !== null) { openMenu.remove(); openMenu = null; }
}

// items: [{ label, action, disabled }] with null for a separator.
function showMenu(items, x, y) {
  closeMenu();
  const menu = document.createElement("div");
  menu.className = "tas-menu";
  for (const item of items) {
    if (item === null) {
      const sep = document.createElement("div");
      sep.className = "tas-menu-sep";
      menu.appendChild(sep);
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = item.label;
    button.disabled = !!item.disabled;
    button.addEventListener("click", () => { closeMenu(); item.action(); scrollEl.focus({ preventScroll: true }); });
    menu.appendChild(button);
  }
  menu.addEventListener("contextmenu", (e) => e.preventDefault());
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4)) + "px";
  openMenu = menu;
}

window.addEventListener("mousedown", (e) => {
  if (openMenu !== null && !openMenu.contains(e.target)) closeMenu();
  // Clicking anywhere but the screen backs out of aiming the light gun.
  if (aimRows !== null && !screenWrap.contains(e.target)) cancelAim();
  if (!controllerMenu.hidden && !controllerMenu.contains(e.target) && e.target !== controllersButton) controllerMenu.hidden = true;
}, true);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeMenu(); cancelAim(); controllerMenu.hidden = true; }
});
window.addEventListener("blur", closeMenu);

// onGun: the right-click was on a Light gun cell, so the menu also offers "Clear".
function showContextMenu(x, y, onGun) {
  const noClipboard = clipboard === null || clipboard.length === 0;
  const noSelection = selStart < 0;
  const items = [
    { label: "Copy", action: copySelectedTasFrames, disabled: noSelection },
    { label: "Paste", action: () => pasteTasFrames(false), disabled: noClipboard },
    { label: "Paste Insert", action: () => pasteTasFrames(true), disabled: noClipboard },
    null,
    { label: "Insert", action: insertOneTasFrame },
    { label: "Insert # of Frames...", action: insertTasFrames },
    { label: "Delete", action: deleteSelectedTasFrames, disabled: noSelection }
  ];
  if (onGun) items.unshift({ label: "Clear", action: clearGunOnSelection, disabled: noSelection }, null);
  showMenu(items, x, y);
}

// "Add Inputs": toggles a button on every highlighted frame (or aims / clears the light gun on them).
function showAddInputsMenu(invoker) {
  const rect = invoker.getBoundingClientRect();
  const items = [];
  for (const col of columns) {
    if (col.kind === "btn") {
      items.push({ label: col.label, action: () => toggleInputOnSelection(col.bit, col.mul) });
    } else if (col.kind === "gun") {
      items.push({ label: "Light gun: aim and fire...", action: () => { if (selStart >= 0) armAim(selStart, selEnd); }, disabled: selStart < 0 });
      items.push({ label: "Light gun: clear", action: clearGunOnSelection, disabled: selStart < 0 });
    }
  }
  showMenu(items, rect.left, rect.bottom + 2);
}

// ---------------------------------------------------------------------------------------------
// Memory viewer: the whole CPU address space ($0000-$FFFF), 16 bytes per row plus ASCII, read
// live without disturbing the game. View only.
// ---------------------------------------------------------------------------------------------
const MEM_ROWS = 4096;
const MEM_ROW_HEIGHT = 18;
const HEX2 = [];
for (let i = 0; i < 256; i++) HEX2.push((i < 16 ? "0" : "") + i.toString(16).toUpperCase());
let memEnabled = false;
let memPool = [];
let memGotoAddress = -1; // byte highlighted by "Go to address", or -1

function hex4(v) { return HEX2[(v >> 8) & 0xFF] + HEX2[v & 0xFF]; }

function makeMemRow() {
  const el = document.createElement("div");
  el.className = "mem-row";
  const addr = document.createElement("span");
  addr.className = "mem-addr";
  el.appendChild(addr);
  const bytes = [];
  for (let i = 0; i < 16; i++) {
    const b = document.createElement("span");
    b.className = "mem-byte";
    el.appendChild(b);
    bytes.push(b);
  }
  const ascii = document.createElement("span");
  ascii.className = "mem-ascii";
  el.appendChild(ascii);
  memRowsEl.appendChild(el);
  return { el, addr, bytes, ascii, row: -2, values: new Int16Array(16).fill(-1), asciiText: "", mark: -1 };
}

function renderMemory() {
  if (!memEnabled) return;
  const first = Math.max(0, Math.floor(memScroll.scrollTop / MEM_ROW_HEIGHT));
  const visible = Math.ceil(memScroll.clientHeight / MEM_ROW_HEIGHT) + 1;
  while (memPool.length < visible) memPool.push(makeMemRow());
  memRowsEl.style.transform = "translateY(" + (first * MEM_ROW_HEIGHT) + "px)";
  const bus = nes.bus;
  for (let i = 0; i < memPool.length; i++) {
    const slot = memPool[i];
    const row = first + i;
    if (i >= visible || row >= MEM_ROWS) {
      if (slot.row !== -1) { slot.el.style.display = "none"; slot.row = -1; }
      continue;
    }
    if (slot.row === -1) slot.el.style.display = "";
    const base = row * 16;
    if (slot.row !== row) {
      slot.addr.textContent = "$" + hex4(base);
      slot.row = row;
    }
    let ascii = "";
    for (let b = 0; b < 16; b++) {
      const val = bus.debugRead(base + b) & 0xFF;
      if (slot.values[b] !== val) { slot.bytes[b].textContent = HEX2[val]; slot.values[b] = val; }
      ascii += (val >= 0x20 && val < 0x7F) ? String.fromCharCode(val) : ".";
    }
    if (slot.asciiText !== ascii) { slot.ascii.textContent = ascii; slot.asciiText = ascii; }
    const mark = (memGotoAddress >> 4) === row ? (memGotoAddress & 15) : -1;
    if (slot.mark !== mark) {
      if (slot.mark >= 0) slot.bytes[slot.mark].classList.remove("mark");
      if (mark >= 0) slot.bytes[mark].classList.add("mark");
      slot.el.classList.toggle("mark", mark >= 0);
      slot.mark = mark;
    }
  }
}

function setMemoryViewer(enabled) {
  memEnabled = enabled;
  memBox.checked = enabled;
  memWindow.hidden = !enabled;
  if (enabled) renderMemory();
}

function gotoMemoryAddress() {
  const text = memGotoField.value.trim().replace("$", "").replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{1,8}$/.test(text)) {
    window.alert("Enter a valid hex address (0000-FFFF)");
    return;
  }
  const address = parseInt(text, 16) & 0xFFFF;
  const top = (address >> 4) * MEM_ROW_HEIGHT;
  if (top < memScroll.scrollTop || top + MEM_ROW_HEIGHT > memScroll.scrollTop + memScroll.clientHeight) {
    memScroll.scrollTop = Math.max(0, top - MEM_ROW_HEIGHT * 2);
  }
  memGotoAddress = address;
  renderMemory();
}

function buildMemoryHeader() {
  const head = $("memHead");
  const addr = document.createElement("span");
  addr.className = "mem-addr";
  addr.textContent = "Address";
  head.appendChild(addr);
  for (let i = 0; i < 16; i++) {
    const b = document.createElement("span");
    b.className = "mem-byte";
    b.textContent = HEX2[i];
    head.appendChild(b);
  }
  const ascii = document.createElement("span");
  ascii.className = "mem-ascii";
  ascii.textContent = "ASCII";
  head.appendChild(ascii);
  $("memSpacer").style.height = (MEM_ROWS * MEM_ROW_HEIGHT) + "px";
}

memScroll.addEventListener("scroll", renderMemory);
memBox.addEventListener("change", () => setMemoryViewer(memBox.checked));
$("memGotoButton").addEventListener("click", gotoMemoryAddress);
memGotoField.addEventListener("keydown", (e) => { if (e.key === "Enter") gotoMemoryAddress(); });

// ---------------------------------------------------------------------------------------------
// Buttons, keys, files
// ---------------------------------------------------------------------------------------------
function readFile(input, asText, handler) {
  input.addEventListener("change", () => {
    const file = input.files[0];
    input.value = ""; // so picking the same file again still fires
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => handler(reader.result, file.name);
    reader.onerror = () => showMessage("Couldn't read " + file.name + ".", true);
    if (asText) reader.readAsText(file); else reader.readAsArrayBuffer(file);
  });
}

const romInput = $("romFile");
const tasInput = $("tasFile");
readFile(romInput, false, (buffer, name) => loadRomBytes(new Uint8Array(buffer), name));
readFile(tasInput, true, (text, name) => loadTasText(text, name));

$("openRomButton").addEventListener("click", () => {
  if (confirmDiscard("Opening a ROM")) romInput.click();
});
$("loadTasButton").addEventListener("click", () => {
  if (confirmDiscard("Loading a TAS")) tasInput.click();
});
$("saveTasButton").addEventListener("click", () => { saveTas(); });

// "Load Road Rage ROM": the same ROM the Games page plays.
const ROAD_RAGE_URL = "roms/Road Rage.nes";
$("loadRoadRageButton").addEventListener("click", async () => {
  if (!confirmDiscard("Loading Road Rage")) return;
  showMessage("Loading Road Rage...");
  try {
    const response = await fetch(ROAD_RAGE_URL);
    if (!response.ok) throw new Error("HTTP " + response.status);
    loadRomBytes(new Uint8Array(await response.arrayBuffer()), "Road Rage.nes");
  } catch (e) {
    showMessage("Couldn't load the Road Rage ROM (" + e.message + "). If you opened this page straight "
      + "from a file, use Open ROM... and pick roms/Road Rage.nes instead.", true);
  }
});

playButton.addEventListener("click", () => setPlaying(!playing));
$("insertFramesButton").addEventListener("click", insertTasFrames);
$("addInputsButton").addEventListener("click", (e) => showAddInputsMenu(e.currentTarget));

// Controller setup menu
controllersButton.addEventListener("click", () => { controllerMenu.hidden = !controllerMenu.hidden; });
port1Select.addEventListener("change", () => setPortConfig(port1Select.value, config.port2, config.enableP2));
port2Select.addEventListener("change", () => setPortConfig(config.port1, port2Select.value, config.enableP2));
enableP2Box.addEventListener("change", () => setPortConfig(config.port1, config.port2, enableP2Box.checked));

scrollEl.addEventListener("keydown", (e) => {
  if (!nes.romLoaded()) return;
  const ctrl = e.ctrlKey || e.metaKey;
  if (e.key === "Delete") { deleteSelectedTasFrames(); e.preventDefault(); }
  else if (ctrl && (e.key === "c" || e.key === "C")) { copySelectedTasFrames(); e.preventDefault(); }
  else if (ctrl && (e.key === "v" || e.key === "V")) { pasteTasFrames(e.shiftKey); e.preventDefault(); }
});

window.addEventListener("beforeunload", (e) => {
  if (dirty) { e.preventDefault(); e.returnValue = ""; }
});

syncConfigControls();
applyPortConfig();
rebuildTimeline();
buildMemoryHeader();
blankScreen();
refresh();

// Handy for poking at the emulator from the browser console.
window.tasMaker = {
  nes, loadRomBytes, loadTasText, tasFileText, setPortConfig, setMemoryViewer,
  getState: () => ({
    inputs: inputs.slice(), playhead, emuFrame, emuValid, validFrontier, selStart, selEnd, playing,
    checkpoints: checkpoints.size, checkpointInterval,
    config: Object.assign({}, config), columns: columns.map((c) => c.name), aimRows: aimRows === null ? null : aimRows.slice(), aimArmed
  })
};
})();
