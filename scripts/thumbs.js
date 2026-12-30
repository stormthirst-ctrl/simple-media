/**
 * Small preview pictures, made the first time a file is seen and then shared by every world.
 * They live in simple-media/thumbs/<00-ff>/, named after the file's path.
 */
import { KIND, hash } from "./library.js";
import { HOME, browse, ensureFolder, route, upload } from "./storage.js";

const SIZE = 192;
const SMALL = 24 * 1024;       // a file this small is its own preview
const LARGE = 6 * 1024 * 1024; // battle maps: open these one at a time to spare memory
const AT_ONCE = 6;

const thumbId = file => hash(`${file.folder.source}:${file.url}`);
const thumbUrl = id => route(`${HOME}/thumbs/${id.slice(0, 2)}/${id}.webp`);

const once = new Map(); // folder checks in progress or done
function remember(key, job) {
  if (!once.has(key)) once.set(key, job().catch(err => { once.delete(key); throw err; }));
  return once.get(key);
}

const madeFolders = () => remember("*", async () => {
  await ensureFolder(HOME);
  await ensureFolder(`${HOME}/thumbs`);
  return new Set((await browse("data", `${HOME}/thumbs`)).dirs.map(d => d.slice(-2)));
});

/** Which previews already exist in one of the 256 folders. */
const known = bucket => remember(bucket, async () => {
  if (!(await madeFolders()).has(bucket)) return new Set();
  const { files } = await browse("data", `${HOME}/thumbs/${bucket}`);
  return new Set(files.map(f => f.slice(f.lastIndexOf("/") + 1, -5)));
});

async function store(id, blob) {
  const bucket = id.slice(0, 2);
  const folders = await madeFolders();
  if (!folders.has(bucket)) {
    await remember(`make ${bucket}`, () => ensureFolder(`${HOME}/thumbs/${bucket}`));
    folders.add(bucket);
  }
  await upload(`${HOME}/thumbs/${bucket}`, `${id}.webp`, blob, "image/webp");
  (await known(bucket)).add(id);
}

let largeQueue = Promise.resolve();
const oneLargeAtATime = job => (largeQueue = largeQueue.catch(() => {}).then(job));

function shrink(picture, width, height) {
  const scale = Math.min(1, SIZE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error("no picture"))), "image/webp", 0.8));
}

async function shrinkImage(blob) {
  const bitmap = await createImageBitmap(blob);
  try { return await shrink(bitmap, bitmap.width, bitmap.height); } finally { bitmap.close(); }
}

async function shrinkVideo(url) {
  const video = document.createElement("video");
  Object.assign(video, { muted: true, preload: "auto", crossOrigin: "anonymous" });
  const event = name => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("video took too long")), 20_000);
    video.addEventListener(name, () => { clearTimeout(timer); resolve(); }, { once: true });
    video.addEventListener("error", () => { clearTimeout(timer); reject(new Error("video cannot be read")); }, { once: true });
  });
  try {
    const loaded = event("loadeddata");
    video.src = url;
    await loaded;
    if (Number.isFinite(video.duration) && video.duration > 0) {
      const sought = event("seeked");
      video.currentTime = video.duration * 0.4; // effects usually start and end empty
      await sought;
    }
    return await shrink(video, video.videoWidth, video.videoHeight);
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

/** Address of a preview for this file, making and saving one if needed. */
async function make(file, { saveAll = false, replace = false } = {}) {
  const original = route(file.url);
  if (/\.svg$/i.test(file.name)) return { url: original };
  const id = thumbId(file);
  if (!replace && (await known(id.slice(0, 2))).has(id)) return { url: thumbUrl(id) };
  let small;
  if (file.kind === KIND.video) small = await shrinkVideo(original);
  else {
    const response = await fetch(original);
    if (!response.ok) throw new Error(`the file is missing (${response.status})`);
    const blob = await response.blob();
    if (blob.size <= SMALL && !saveAll) return { url: original };
    small = blob.size > LARGE ? await oneLargeAtATime(() => shrinkImage(blob)) : await shrinkImage(blob);
  }
  // Showing the preview must not depend on being able to save it.
  try { await store(id, small); } catch (err) {
    if (saveAll) throw err;
    console.warn(`${HOME} | preview not saved:`, err.message);
  }
  return { url: URL.createObjectURL(small), temporary: true };
}

/* ---------- Previews for what is on screen: newest request first ---------- */

const wanted = new Map();
let running = 0;

function pump() {
  while (running < AT_ONCE && wanted.size) {
    const [key, job] = [...wanted].at(-1);
    wanted.delete(key);
    running++;
    make(job.file).then(job.done, job.failed).finally(() => { running--; pump(); });
  }
}

export function request(key, file, done, failed) { wanted.set(key, { file, done, failed }); pump(); }
export function cancel(key) { return wanted.delete(key); }

/** Make previews for many files ahead of time. */
export async function makeMany(files, { onProgress, signal, replace }) {
  let done = 0, failed = 0, next = 0;
  const worker = async () => {
    while (next < files.length && !signal.aborted) {
      const file = files[next++]();
      try {
        if (file.kind !== KIND.audio) {
          const result = await make(file, { saveAll: true, replace });
          if (result.temporary) URL.revokeObjectURL(result.url);
        }
      } catch (err) {
        failed++;
        if (failed <= 20) console.warn(`${HOME} | no preview for ${file.url}:`, err.message);
      }
      done++;
      onProgress({ done, failed, total: files.length });
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  return { done, failed };
}
