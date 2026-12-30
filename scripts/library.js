/**
 * The index itself: what is stored, how it is packed, and how it is searched.
 * Nothing in this file touches Foundry, so it can be tested on its own.
 */
const KINDS = {
  image: ["png", "webp", "jpg", "jpeg", "svg", "gif", "avif", "bmp", "apng", "tif", "tiff"],
  video: ["webm", "mp4", "m4v", "ogv"],
  audio: ["mp3", "ogg", "wav", "flac", "m4a", "opus", "aac"]
};
export const KIND = { image: 1, video: 2, audio: 4 };
const BY_EXT = new Map(Object.entries(KINDS).flatMap(([kind, list]) => list.map(ext => [ext, KIND[kind]])));

export const SHARDS = 64;

export function kindOf(name) {
  return BY_EXT.get(name.slice(name.lastIndexOf(".") + 1).toLowerCase()) ?? 0;
}

export function decode(path) {
  if (!path.includes("%")) return path;
  try { return decodeURIComponent(path); } catch { return path; } // a real % in a file name
}

/** A quick, stable hash. crypto.subtle is missing when Foundry is opened over plain http. */
export function hash(text) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (b >>> 0).toString(16).padStart(8, "0") + (a >>> 0).toString(16).padStart(8, "0");
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const folderKey = (source, path) => `${source}:${path}`;
export const isInside = (path, parent) => parent === "" || path === parent || path.startsWith(`${parent}/`);

/** Make a folder record from the file paths Foundry returned for it, or null if it holds no media. */
export function makeFolder(source, path, files) {
  const names = [];
  let prefix = null;
  for (const file of files) {
    const cut = file.lastIndexOf("/") + 1;
    const name = file.slice(cut);
    if (!kindOf(name)) continue;
    prefix ??= file.slice(0, cut);
    names.push(name);
  }
  if (!names.length) return null;
  return { source, path, prefix, names: names.sort(compare) };
}

/* ---------- Packing: a shard is a compressed list of folders ---------- */

async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

export async function pack(folders) {
  const plain = JSON.stringify(folders.map(f => [f.source, f.path, f.prefix, f.names]));
  const bytes = await pipe(new TextEncoder().encode(plain), new CompressionStream("gzip"));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { hash: hash(plain), text: JSON.stringify({ gz: btoa(binary) }) };
}

export async function unpack(text) {
  const bytes = Uint8Array.from(atob(JSON.parse(text).gz), c => c.charCodeAt(0));
  const plain = new TextDecoder().decode(await pipe(bytes, new DecompressionStream("gzip")));
  const folders = JSON.parse(plain).map(([source, path, prefix, names]) => ({ source, path, prefix, names }));
  return { hash: hash(plain), folders };
}

export const shardOf = folder => parseInt(hash(folderKey(folder.source, folder.path)).slice(-4), 16) % SHARDS;

/* ---------- Searching ---------- */

const isWordChar = c => (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c > 127;

/** 2 = the term starts a word, 1 = it is somewhere inside, 0 = absent. */
function match(text, term) {
  let at = text.indexOf(term);
  if (at < 0) return 0;
  while (at >= 0) {
    if (at === 0 || !isWordChar(text.charCodeAt(at - 1))) return 2;
    at = text.indexOf(term, at + 1);
  }
  return 1;
}

export function parseQuery(query) {
  const want = [], avoid = [];
  for (let word of query.toLowerCase().split(/[\s_]+/)) {
    const not = word.startsWith("-") && word.length > 1;
    if (not) word = word.slice(1);
    if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1); // barrels finds barrel
    if (word) (not ? avoid : want).push(word);
  }
  return { want, avoid };
}

export class Library {
  constructor(folders) {
    this.folders = folders.sort((a, b) => compare(a.source, b.source) || compare(a.path, b.path));
    this.starts = new Uint32Array(folders.length + 1);
    this.folders.forEach((f, i) => { this.starts[i + 1] = this.starts[i] + f.names.length; });
    this.size = this.starts[folders.length];
    this.kinds = new Uint8Array(this.size);
    let n = 0;
    for (const f of this.folders) {
      f.lowerPath = f.path.toLowerCase();
      f.lower = f.names.map(name => decode(name).toLowerCase());
      for (const name of f.names) this.kinds[n++] = kindOf(name);
    }
  }

  /** Files are known by number; this turns a number back into a file. */
  file(id) {
    let low = 0, high = this.folders.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid] <= id) low = mid; else high = mid - 1;
    }
    const folder = this.folders[low];
    const raw = folder.names[id - this.starts[low]];
    return { id, folder, name: decode(raw), url: folder.prefix + raw, kind: this.kinds[id] };
  }

  /** Best matches first: words in the file name, then parts of words, then folder names. */
  search({ query = "", kinds = 7, source = null, path = "", unique = false } = {}) {
    const { want, avoid } = parseQuery(query);
    const tiers = [[], [], []];
    this.folders.forEach((f, i) => {
      if (source && (f.source !== source || !isInside(f.path, path))) return;
      if (avoid.some(t => f.lowerPath.includes(t))) return;
      const inPath = want.map(t => f.lowerPath.includes(t));
      const start = this.starts[i];
      for (let n = 0; n < f.lower.length; n++) {
        if (!(this.kinds[start + n] & kinds)) continue;
        const name = f.lower[n];
        let tier = 0;
        for (let t = 0; t < want.length; t++) {
          const found = match(name, want[t]);
          if (found === 2) continue;
          if (found === 1) tier = Math.max(tier, 1);
          else if (inPath[t]) tier = 2;
          else { tier = -1; break; }
        }
        if (tier < 0 || avoid.some(t => name.includes(t))) continue;
        tiers[tier].push(start + n);
      }
    });
    const found = tiers.flat();
    if (!unique) return found;
    const seen = new Set();
    return found.filter(id => {
      const name = this.file(id).name.toLowerCase();
      const stem = `${this.kinds[id]}${name.slice(0, name.lastIndexOf("."))}`;
      return !seen.has(stem) && seen.add(stem);
    });
  }

  /** Folder tree with a file count on every branch. */
  tree() {
    const roots = new Map();
    for (const f of this.folders) {
      if (!roots.has(f.source)) roots.set(f.source, { source: f.source, path: "", name: "", count: 0, children: new Map() });
      let node = roots.get(f.source);
      node.count += f.names.length;
      if (!f.path) continue;
      let path = "";
      for (const part of f.path.split("/")) {
        path = path ? `${path}/${part}` : part;
        if (!node.children.has(part)) node.children.set(part, { source: f.source, path, name: part, count: 0, children: new Map() });
        node = node.children.get(part);
        node.count += f.names.length;
      }
    }
    return roots;
  }
}
