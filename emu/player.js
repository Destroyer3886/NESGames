// The Play page: runs a ROM in real time with keyboard / gamepad input, sound, rebindable keys
// and fullscreen. Uses the same emulator core as the TAS Maker.
// Load order: cpu.js, ppu.js, apu.js, cartridge.js, nes.js, then this file.
// The page calls NESPlayer.start(romBytes) once it has the ROM.
(function (global) {
"use strict";
const NES = global.NES;

const FRAME_MS = 1000 / 60.0988; // NTSC frame rate
const STORAGE_KEY = "nesKeybinds";
const MUTE_KEY = "nesMuted";

// Controller bits, in the order the NES shifts them out.
const BUTTONS = [
  { id: "up",     label: "Up",     bit: 0x10 },
  { id: "down",   label: "Down",   bit: 0x20 },
  { id: "left",   label: "Left",   bit: 0x40 },
  { id: "right",  label: "Right",  bit: 0x80 },
  { id: "a",      label: "A",      bit: 0x01 },
  { id: "b",      label: "B",      bit: 0x02 },
  { id: "select", label: "Select", bit: 0x04 },
  { id: "start",  label: "Start",  bit: 0x08 }
];

// Keys are stored as KeyboardEvent.code values, so they don't depend on the keyboard layout.
const DEFAULT_BINDS = {
  p1: { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
        a: "KeyX", b: "KeyZ", select: "KeyV", start: "Enter" },
  p2: { up: "", down: "", left: "", right: "", a: "", b: "", select: "", start: "" }
};
const PLAYERS = ["p1", "p2"];

const $ = (id) => document.getElementById(id);
const canvas = $("screen");
const screenWrap = $("screenWrap");
const pauseButton = $("pauseButton");
const resetButton = $("resetButton");
const muteButton = $("muteButton");
const controlsButton = $("controlsButton");
const fullscreenButton = $("fullscreenButton");
const controlsDialog = $("controlsDialog");
const bindTable = $("bindTable");
const hintEl = $("controlsHint");

const nes = new NES.Console();
const screenCtx = canvas.getContext("2d");
const screenImage = screenCtx.createImageData(256, 240);
const screenPixels = new Uint32Array(screenImage.data.buffer);

// ---------------------------------------------------------------------------------------------
// Key bindings
// ---------------------------------------------------------------------------------------------
let binds = loadBinds();
let keyMap = new Map(); // code -> { player: 0|1, bit }
const held = [0, 0];    // keyboard button bits per player

function loadBinds() {
  const result = { p1: Object.assign({}, DEFAULT_BINDS.p1), p2: Object.assign({}, DEFAULT_BINDS.p2) };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    for (const p of PLAYERS) {
      for (const b of BUTTONS) {
        if (saved && saved[p] && typeof saved[p][b.id] === "string") result[p][b.id] = saved[p][b.id];
      }
    }
  } catch (e) {}
  return result;
}

function saveBinds() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(binds)); } catch (e) {}
}

function rebuildKeyMap() {
  keyMap = new Map();
  PLAYERS.forEach((p, player) => {
    for (const b of BUTTONS) {
      if (binds[p][b.id]) keyMap.set(binds[p][b.id], { player, bit: b.bit });
    }
  });
  held[0] = 0;
  held[1] = 0;
}

// "KeyX" -> "X", "ArrowUp" -> "Up arrow", "Digit1" -> "1", "Numpad4" -> "Numpad 4" ...
function keyName(code) {
  if (!code) return "(none)";
  let m;
  if ((m = /^Key([A-Z])$/.exec(code))) return m[1];
  if ((m = /^Digit(\d)$/.exec(code))) return m[1];
  if ((m = /^Arrow(\w+)$/.exec(code))) return m[1] + " arrow";
  if ((m = /^Numpad(.+)$/.exec(code))) return "Numpad " + m[1];
  if ((m = /^(Shift|Control|Alt|Meta)(Left|Right)$/.exec(code))) return m[2] + " " + (m[1] === "Control" ? "Ctrl" : m[1]);
  return code.replace(/([a-z])([A-Z])/g, "$1 $2");
}

function updateHint() {
  hintEl.textContent = BUTTONS
    .filter((b) => binds.p1[b.id])
    .map((b) => b.label + ": " + keyName(binds.p1[b.id]))
    .join("  ·  ");
}

// ---------------------------------------------------------------------------------------------
// Controls dialog
// ---------------------------------------------------------------------------------------------
let listening = null; // { player: "p1"|"p2", id } while waiting for a key press
let escCancelledAt = -1000; // when Esc last cancelled a wait, so that same press doesn't also close the dialog

function renderBindTable() {
  bindTable.textContent = "";
  const head = document.createElement("tr");
  for (const text of ["Button", "Player 1", "Player 2"]) {
    const th = document.createElement("th");
    th.textContent = text;
    head.appendChild(th);
  }
  bindTable.appendChild(head);

  for (const b of BUTTONS) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.textContent = b.label;
    tr.appendChild(name);
    for (const p of PLAYERS) {
      const td = document.createElement("td");
      const isListening = listening !== null && listening.player === p && listening.id === b.id;
      const keyButton = document.createElement("button");
      keyButton.type = "button";
      keyButton.className = "bind-key" + (isListening ? " listening" : "") + (binds[p][b.id] ? "" : " unset");
      keyButton.textContent = isListening ? "Press a key..." : keyName(binds[p][b.id]);
      keyButton.addEventListener("click", () => {
        listening = isListening ? null : { player: p, id: b.id };
        renderBindTable();
      });
      td.appendChild(keyButton);

      const clearButton = document.createElement("button");
      clearButton.type = "button";
      clearButton.className = "bind-clear";
      clearButton.textContent = "×";
      clearButton.title = "Remove this key";
      clearButton.disabled = !binds[p][b.id];
      clearButton.addEventListener("click", () => {
        listening = null;
        setBind(p, b.id, "");
      });
      td.appendChild(clearButton);
      tr.appendChild(td);
    }
    bindTable.appendChild(tr);
  }
}

function setBind(player, id, code) {
  // One key can only do one thing: take it away from whatever had it before.
  if (code) {
    for (const p of PLAYERS) {
      for (const b of BUTTONS) {
        if (binds[p][b.id] === code) binds[p][b.id] = "";
      }
    }
  }
  binds[player][id] = code;
  saveBinds();
  rebuildKeyMap();
  updateHint();
  renderBindTable();
}

function openControls() {
  listening = null;
  renderBindTable();
  if (document.fullscreenElement) document.exitFullscreen();
  controlsDialog.showModal();
  held[0] = 0;
  held[1] = 0;
}

controlsButton.addEventListener("click", openControls);
$("controlsDone").addEventListener("click", () => controlsDialog.close());
$("controlsDefaults").addEventListener("click", () => {
  listening = null;
  binds = { p1: Object.assign({}, DEFAULT_BINDS.p1), p2: Object.assign({}, DEFAULT_BINDS.p2) };
  saveBinds();
  rebuildKeyMap();
  updateHint();
  renderBindTable();
});
// Listens on the window, not the dialog: redrawing the table removes the button that was just
// clicked, so keyboard focus falls back to the page and the key press never reaches the dialog.
window.addEventListener("keydown", (e) => {
  if (listening === null || !controlsDialog.open) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.code === "Escape") {
    listening = null;
    escCancelledAt = performance.now();
    renderBindTable();
    return;
  }
  if (!e.code) return;
  const target = listening;
  listening = null;
  setBind(target.player, target.id, e.code);
}, true);
// Esc while waiting for a key cancels the wait, not the whole dialog.
controlsDialog.addEventListener("cancel", (e) => {
  if (listening !== null || performance.now() - escCancelledAt < 250) e.preventDefault();
});
controlsDialog.addEventListener("close", () => {
  listening = null;
  lastTick = performance.now();
  frameDebt = 0;
});

// ---------------------------------------------------------------------------------------------
// Keyboard and gamepad input
// ---------------------------------------------------------------------------------------------
window.addEventListener("keydown", (e) => {
  if (controlsDialog.open || e.ctrlKey || e.metaKey || e.altKey) return;
  const bind = keyMap.get(e.code);
  if (!bind) return;
  e.preventDefault(); // keeps the arrow keys from scrolling the page
  held[bind.player] |= bind.bit;
});
window.addEventListener("keyup", (e) => {
  const bind = keyMap.get(e.code);
  if (bind) held[bind.player] &= ~bind.bit;
});
// Key-up events are lost while the page isn't focused, so let go of everything.
window.addEventListener("blur", () => { held[0] = 0; held[1] = 0; });

// Standard-layout gamepads: the first one connected is player 1, the second player 2.
function gamepadBits(player) {
  if (!navigator.getGamepads) return 0;
  let seen = 0;
  for (const pad of navigator.getGamepads()) {
    if (!pad || !pad.connected) continue;
    if (seen++ !== player) continue;
    const down = (i) => pad.buttons[i] !== undefined && pad.buttons[i].pressed;
    const axis = (i) => (pad.axes[i] !== undefined ? pad.axes[i] : 0);
    let bits = 0;
    if (down(1) || down(3)) bits |= 0x01;          // A: right / top face button
    if (down(0) || down(2)) bits |= 0x02;          // B: bottom / left face button
    if (down(8)) bits |= 0x04;                     // Select
    if (down(9)) bits |= 0x08;                     // Start
    if (down(12) || axis(1) < -0.5) bits |= 0x10;  // Up
    if (down(13) || axis(1) > 0.5) bits |= 0x20;   // Down
    if (down(14) || axis(0) < -0.5) bits |= 0x40;  // Left
    if (down(15) || axis(0) > 0.5) bits |= 0x80;   // Right
    return bits;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Audio: the APU's samples are queued into an AudioWorklet (same scheme as the TAS Maker)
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

  // Must be called from a user gesture (a key press or click) or the browser keeps the context suspended.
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

let muted = false;
try { muted = localStorage.getItem(MUTE_KEY) === "1"; } catch (e) {}

function applyMute() {
  // With no sink the APU skips mixing entirely.
  nes.apu.audioSink = muted ? null : audioSink;
  if (muted) audio.flush();
  muteButton.textContent = muted ? "Unmute" : "Mute";
  muteButton.classList.toggle("active", muted);
}

muteButton.addEventListener("click", () => {
  muted = !muted;
  try { localStorage.setItem(MUTE_KEY, muted ? "1" : "0"); } catch (e) {}
  applyMute();
});

// Browsers only allow sound after the user has interacted with the page.
window.addEventListener("keydown", () => audio.start(), true);
window.addEventListener("pointerdown", () => audio.start(), true);

// ---------------------------------------------------------------------------------------------
// The frame loop
// ---------------------------------------------------------------------------------------------
let paused = false;
let lastTick = 0;
let frameDebt = 0;

function presentScreen() {
  screenPixels.set(nes.ppu.framebuffer);
  screenCtx.putImageData(screenImage, 0, 0);
}

function tick(now) {
  requestAnimationFrame(tick);
  if (paused || controlsDialog.open) { lastTick = now; return; }
  frameDebt += (now - lastTick) / FRAME_MS;
  lastTick = now;
  // Cap how many frames run in one go after a stall, so a backlog doesn't burst through.
  if (frameDebt > 3) frameDebt = 3;
  if (frameDebt < 1) return;
  while (frameDebt >= 1) {
    nes.bus.setController1(held[0] | gamepadBits(0));
    nes.bus.setController2(held[1] | gamepadBits(1));
    nes.runFrame();
    frameDebt -= 1;
  }
  audio.send();
  presentScreen();
}

function setPaused(value) {
  paused = value;
  pauseButton.textContent = paused ? "Resume" : "Pause";
  pauseButton.classList.toggle("active", paused);
  screenWrap.classList.toggle("paused", paused);
  if (paused) audio.flush();
}

pauseButton.addEventListener("click", () => setPaused(!paused));
resetButton.addEventListener("click", () => {
  nes.bus.reset();
  setPaused(false);
});

// ---------------------------------------------------------------------------------------------
// Fullscreen
// ---------------------------------------------------------------------------------------------
function toggleFullscreen() {
  if (document.fullscreenElement) { document.exitFullscreen(); return; }
  const request = screenWrap.requestFullscreen || screenWrap.webkitRequestFullscreen;
  if (request) request.call(screenWrap);
}
if (!(screenWrap.requestFullscreen || screenWrap.webkitRequestFullscreen)) fullscreenButton.disabled = true;
fullscreenButton.addEventListener("click", toggleFullscreen);
screenWrap.addEventListener("dblclick", toggleFullscreen);

// Toolbar buttons shouldn't keep keyboard focus, or Enter / Space would press them again mid-game.
for (const button of [pauseButton, resetButton, muteButton, fullscreenButton]) {
  button.addEventListener("click", () => button.blur());
}

// ---------------------------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------------------------
rebuildKeyMap();
updateHint();

global.NESPlayer = {
  // romBytes: Uint8Array of a .nes file. Throws an Error with a readable message if it can't be run.
  start(romBytes) {
    // Free play boots like a real console, with the power-on state hardware leaves to chance.
    nes.loadRom(romBytes, true);
    applyMute();
    for (const button of [pauseButton, resetButton, muteButton, controlsButton, fullscreenButton]) {
      if (button !== fullscreenButton || screenWrap.requestFullscreen || screenWrap.webkitRequestFullscreen) {
        button.disabled = false;
      }
    }
    lastTick = performance.now();
    requestAnimationFrame(tick);
  }
};
})(typeof globalThis !== "undefined" ? globalThis : this);
