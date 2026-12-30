/**
 * Reading and writing files through Foundry. Everything is kept in Data/simple-media,
 * outside any world and outside the module, so worlds share it and updates leave it alone.
 */
import { SHARDS, Library, decode, folderKey, isInside, makeFolder, pack, shardOf, unpack } from "./library.js";

export const HOME = "simple-media";
const MANIFEST = "index.json";
const FORMAT = 1;
const AT_ONCE = 8;
const TIMEOUT = 60_000;
export const DEFAULT_SKIP = ["worlds", "systems", "moulinette/thumbs"];
const SKIP_NAMES = new Set([".git", "node_modules"]);
const PUBLIC_ROOTS = ["icons", "sounds"];

const picker = () => foundry.applications.apps.FilePicker.implementation;
export const route = path => (/^([a-z]+:)?\/\//i.test(path) || path.startsWith("data:") ? path : foundry.utils.getRoute(path));

function withTimeout(promise) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Foundry did not answer")), TIMEOUT); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export async function browse(source, path) {
  const result = await withTimeout(picker().browse(source, path));
  return { dirs: result.dirs.map(d => decode(d).replace(/^\/+|\/+$/g, "")), files: result.files };
}

export async function upload(folder, name, content, type) {
  const result = await withTimeout(picker().upload("data", folder, new File([content], name, { type }), {}, { notify: false }));
  if (!result?.path) throw new Error(`Foundry could not save ${folder}/${name}`);
}

export async function ensureFolder(path) {
  const cut = path.lastIndexOf("/");
  const parent = cut < 0 ? "" : path.slice(0, cut);
  if ((await browse("data", parent)).dirs.includes(path)) return;
  try {
    await picker().createDirectory("data", path);
  } catch (err) {
    if (!(await browse("data", parent)).dirs.includes(path)) throw err; // someone else may have just made it
  }
}

/** Run a job over a list that may grow, a few at a time. */
export async function eachOf(queue, limit, job) {
  let running = 0;
  return new Promise((resolve, reject) => {
    let failed = false;
    const next = () => {
      if (failed) return;
      if (!queue.length && !running) return resolve();
      while (queue.length && running < limit) {
        running++;
        job(queue.pop()).then(() => { running--; next(); }, err => { failed = true; reject(err); });
      }
    };
    next();
  });
}

const emptyManifest = () => ({ format: FORMAT, revision: 0, updated: null, skip: DEFAULT_SKIP, shards: {} });

export async function readManifest() {
  const response = await fetch(route(`${HOME}/${MANIFEST}`), { cache: "no-store" });
  if (response.status === 404) return emptyManifest();
  if (!response.ok) throw new Error(`The index could not be read (${response.status})`);
  const manifest = await response.json();
  if (manifest.format > FORMAT) throw new Error("This index was made by a newer version of Simple Media. Please update the module.");
  return manifest;
}

const shardFile = (n, slot) => `${String(n).padStart(2, "0")}${slot}.json`;

export async function readFolders(manifest) {
  const folders = [];
  await eachOf(Object.entries(manifest.shards), AT_ONCE, async ([n, { slot, hash }]) => {
    const response = await fetch(route(`${HOME}/index/${shardFile(n, slot)}`) + `?v=${hash}`);
    if (!response.ok) throw new Error("Part of the index is missing. Click Check for new files to repair it.");
    const part = await unpack(await response.text()).catch(() => null);
    if (part?.hash !== hash) throw new Error("Part of the index is damaged. Click Check for new files to repair it.");
    for (const f of part.folders) folders.push(f);
  });
  return folders;
}

/**
 * Save the index. Each part has two files and only the unused one is written; the manifest
 * goes last. If the browser closes half way, the old index is still whole.
 */
export async function save(manifest, folders, { rewrite = false } = {}) {
  await ensureFolder(HOME);
  await ensureFolder(`${HOME}/index`);
  const groups = Array.from({ length: SHARDS }, () => []);
  for (const f of folders) groups[shardOf(f)].push(f);
  const shards = {};
  await eachOf(groups.map((group, n) => ({ group, n })), AT_ONCE, async ({ group, n }) => {
    if (!group.length) return;
    group.sort((a, b) => (folderKey(a.source, a.path) < folderKey(b.source, b.path) ? -1 : 1));
    const { hash, text } = await pack(group);
    const old = manifest.shards[n];
    if (old?.hash === hash && !rewrite) { shards[n] = old; return; }
    const slot = old?.slot === "a" ? "b" : "a";
    await upload(`${HOME}/index`, shardFile(n, slot), text, "application/json");
    shards[n] = { slot, hash };
  });
  const next = { ...manifest, format: FORMAT, shards, revision: manifest.revision + 1, updated: new Date().toISOString() };
  await upload(HOME, MANIFEST, JSON.stringify(next), "application/json");
  return next;
}

/* ---------- Looking through the folders ---------- */

const skipped = (path, skip) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return SKIP_NAMES.has(name) || isInside(path, HOME) || skip.some(s => isInside(path, s));
};

export async function topFolders() {
  return (await browse("data", "")).dirs.filter(d => !skipped(d, [])).sort();
}

/** Where a full check starts. The main folder's own files count too, but not everything under it. */
export async function roots(skip) {
  const list = [{ source: "data", path: "", shallow: true }];
  for (const path of await topFolders()) if (!skipped(path, skip)) list.push({ source: "data", path });
  for (const path of PUBLIC_ROOTS) list.push({ source: "public", path });
  return list;
}

/**
 * Check folders and everything inside them.
 * Returns the folders found, and those Foundry could not open, whose old entries are kept.
 */
export async function scan(starts, skip, { onProgress, signal } = {}) {
  const found = new Map(), failed = [], seen = new Set();
  let checked = 0, files = 0;
  const queue = starts.map(s => ({ ...s, tries: 0 }));
  await eachOf(queue, AT_ONCE, async item => {
    if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
    const key = folderKey(item.source, item.path);
    if (!item.tries && seen.has(key)) return;
    seen.add(key);
    let result;
    try {
      result = await browse(item.source, item.path);
    } catch (err) {
      if (item.tries < 1) queue.push({ ...item, tries: item.tries + 1 });
      else { failed.push(item); console.warn(`${HOME} | could not open ${key}:`, err.message); }
      return;
    }
    const folder = makeFolder(item.source, item.path, result.files);
    if (folder) { found.set(key, folder); files += folder.names.length; }
    if (!item.shallow) {
      for (const path of result.dirs) {
        // Only go down, never sideways or up, whatever a linked folder says.
        if (path === item.path || !isInside(path, item.path) || path.split("/").length > 40) continue;
        if (item.source === "data" && skipped(path, skip)) continue;
        queue.push({ source: item.source, path, tries: 0 });
      }
    }
    checked++;
    onProgress?.({ checked, waiting: queue.length, files });
  });
  if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
  return { found, failed, checked };
}

const under = (f, starts) => starts.some(s => s.source === f.source && (s.shallow ? f.path === s.path : isInside(f.path, s.path)));

/** Put the outcome of a scan into the existing folders. */
export function merge(old, { found, failed }, starts, whole) {
  // After a full check, only folders Foundry failed to open may keep their old entries.
  const kept = old.filter(f => !found.has(folderKey(f.source, f.path)) && (under(f, failed) || (!whole && !under(f, starts))));
  return [...kept, ...found.values()];
}

export { Library };
