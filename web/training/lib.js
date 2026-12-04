// Helpers shared by the training engine, its UI and the content modules.

// --- text ----------------------------------------------------------------------
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// `code` and **bold** in quest texts
export const rich = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
export const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const clock = (secs) => `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;
export const pad2 = (n) => String(n).padStart(2, '0');
export const rot13 = (s) => s.replace(/[a-z]/gi, (c) => String.fromCharCode((c <= 'Z' ? 65 : 97) + (c.toUpperCase().charCodeAt(0) - 52) % 26));
// a word on a line of its own, or between spaces or after a slash: how ls and find print names
export const word = (n) => new RegExp(`(^|[\\s/])${reEsc(n)}(\\s|$)`);

// --- shell input ---------------------------------------------------------------
// a shell prompt line, "user@training:~$ ls": what was typed, not what was shown
export const PROMPT = /^[\w.-]+@[\w.-]+:\S*[#$](\s|$)/;
export function commands(lines) {
  return lines.flatMap(l => l.split(/\s*(?:&&|\|\||;|\|)\s*/)).map(s => s.trim()).filter(Boolean).map((s) => {
    const w = s.split(/\s+/);
    return { name: w[0], args: w.slice(1).join(' ') };
  });
}
// Lines in `cur` that were not in `prev`. The history file is trimmed from
// the front once it is full, so line counts alone are not enough.
export function newLines(prev, cur) {
  if (!prev.length) return cur;
  for (let j = cur.length; j > 0; j--) {
    const n = Math.min(j, prev.length, 8);
    let ok = true;
    for (let t = 0; t < n && ok; t++) ok = cur[j - 1 - t] === prev[prev.length - 1 - t];
    if (ok) return cur.slice(j);
  }
  return cur;
}

// --- cases -----------------------------------------------------------------------
// every run gets a new code; everything a run plants is derived from it
export const newCode = () => 'NX-' + Array.from(crypto.getRandomValues(new Uint8Array(3)), b => b.toString(16).padStart(2, '0')).join('').toUpperCase().replace(/^(.{4})/, '$1-');
export function rng(seed) {                // mulberry32, seeded from a string
  let a = [...seed].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 2654435761) >>> 0, 2166136261);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// r(), int(lo, hi), pick(arr) and hex(n) from one seed
export function dice(seed) {
  const r = rng(seed);
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = (a) => a[Math.floor(r() * a.length)];
  const hex = (n) => Array.from({ length: n }, () => int(0, 15).toString(16)).join('');
  return { r, int, pick, hex };
}

// --- bytes -----------------------------------------------------------------------
export const utf8 = (s) => new TextEncoder().encode(s);
export function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
// Binary noise: non-printable bytes with a few scraps of 1-3 printable ones,
// too short for strings(1) to report.
export function noise(d, n, out = []) {
  for (let i = 0; i < n; i++) {
    if (d.r() < 0.06) { for (let j = d.int(1, 3); j > 0; j--) out.push(d.int(33, 126)); }
    const b = d.int(0, 160);
    out.push(b < 32 ? b : b + 95);               // 0-31 or 127-255
  }
  return out;
}
// A ustar archive of { name, data: Uint8Array, mode, mtime (seconds) }
export function tar(entries) {
  const blocks = [];
  for (const e of entries) {
    const h = new Uint8Array(512);
    const put = (off, len, s) => { const b = utf8(s); h.set(b.subarray(0, len), off); };
    const oct = (off, len, n) => put(off, len, n.toString(8).padStart(len - 1, '0') + '\0');
    put(0, 100, e.name);
    oct(100, 8, e.mode ?? 0o644); oct(108, 8, e.uid ?? 0); oct(116, 8, e.gid ?? 0);
    oct(124, 12, e.data.length); oct(136, 12, Math.floor(e.mtime ?? 0));
    h.fill(32, 148, 156);                        // the checksum counts its own field as spaces
    put(156, 1, '0'); put(257, 6, 'ustar\0'); put(263, 2, '00');
    put(265, 32, e.uname ?? 'root'); put(297, 32, e.gname ?? 'root');
    oct(148, 7, h.reduce((a, b) => a + b, 0)); h[155] = 32;
    blocks.push(h, e.data, new Uint8Array((512 - e.data.length % 512) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of blocks) { out.set(b, o); o += b.length; }
  return out;
}
export async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
export async function sha1(bytes) {
  const h = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(h), b => b.toString(16).padStart(2, '0')).join('');
}
