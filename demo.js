// Closed demos.
//
// Demo ROMs are stored encrypted in the demos/ folder. Both the file name and
// the decryption key are derived from the demo code, so the code itself is
// never stored anywhere on the site. A wrong code simply points at a file
// that does not exist. New demos are created with .tools/add-demo.js.
//
// These values must match .tools/add-demo.js.
const DEMO_SALT = "nes-website-demo-v1";
const DEMO_ITERATIONS = 300000;

function demoSupported() {
  return !!(window.crypto && window.crypto.subtle);
}

async function demoDerive(code) {
  const enc = new TextEncoder();
  const normalized = code.trim().toUpperCase();
  const base = await crypto.subtle.importKey(
    "raw", enc.encode(normalized), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-512", salt: enc.encode(DEMO_SALT), iterations: DEMO_ITERATIONS },
    base, 384));

  const id = Array.from(bits.slice(0, 16), b => b.toString(16).padStart(2, "0")).join("");
  const key = await crypto.subtle.importKey(
    "raw", bits.slice(16, 48), "AES-GCM", false, ["decrypt"]);
  return { id, key };
}

// Returns { name, rom } (rom is a Uint8Array) or null if the code is not valid.
async function loadDemo(code) {
  if (!code || !code.trim()) return null;
  const { id, key } = await demoDerive(code);

  const res = await fetch("demos/" + id + ".bin", { cache: "no-store" });
  if (!res.ok) return null;
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.length < 12 + 16 + 4) return null;

  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: data.slice(0, 12) }, key, data.slice(12)));
  } catch (e) {
    return null;
  }

  // layout: [4 byte info length][info JSON][rom]
  const infoLength = new DataView(plain.buffer).getUint32(0, true);
  const info = JSON.parse(new TextDecoder().decode(plain.slice(4, 4 + infoLength)));
  return { name: info.name, rom: plain.slice(4 + infoLength) };
}
