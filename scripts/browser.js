import { KIND, OTHER, USES, isInside } from "./library.js";
import { Library, merge, readFolders, readManifest, roots, route, save, scan, topFolders } from "./storage.js";
import { cancel, makeMany, request } from "./thumbs.js";

const PAGE = 150;
const NUMBER = new Intl.NumberFormat();
const SOURCES = { data: "Your files", public: "Foundry's own files" };

/** The index is loaded once per session and kept. */
let library = null, manifest = null, loading = null;

async function load(force = false) {
  if (library && !force) return;
  loading ??= (async () => {
    manifest = await readManifest();
    library = new Library(await readFolders(manifest));
  })().finally(() => { loading = null; });
  await loading;
}

function el(tag, props = {}, ...children) {
  const { dataset, ...rest } = props;
  const node = Object.assign(document.createElement(tag), rest);
  if (dataset) Object.assign(node.dataset, dataset);
  node.append(...children); // strings become plain text, so file names can never act as HTML
  return node;
}
const icon = name => el("i", { className: `fa-solid ${name}` });
const button = (label, name, onclick, title = "") => {
  const b = el("button", { type: "button", title, onclick }, icon(name));
  if (label) b.append(` ${label}`);
  else b.setAttribute("aria-label", title);
  return b;
};

/** Squares named in a file, as in Table_Oak_3x2.png, tell us how many pixels make a square. */
export function pixelsPerSquare(name, width, height, fallback) {
  const size = /[_ -](\d{1,2})x(\d{1,2})(?=\.\w+$|[_ -])/i.exec(name);
  if (!size) return fallback;
  const across = width / size[1], down = height / size[2];
  return Number.isFinite(across) && across >= 20 && Math.abs(across - down) / across < 0.05 ? across : fallback;
}

export function defineBrowser() {
  const { ApplicationV2, DialogV2 } = foundry.applications.api;

  return class SimpleMediaBrowser extends ApplicationV2 {
    static DEFAULT_OPTIONS = {
      id: "simple-media-browser",
      window: { title: "Simple Media", icon: "fa-solid fa-photo-film", resizable: true },
      position: { width: 980, height: 680 }
    };

    static #instance = null;
    static async open({ pick = null } = {}) {
      const app = (this.#instance ??= new this());
      app.#pick = pick;
      if (pick) { app.#kinds = pick.kinds; app.#purpose = null; }
      await app.render({ force: true });
      app.bringToFront();
      app.#start();
      return app;
    }

    #pick = null;
    #ui = null;
    #kinds = 7;
    #purpose = null;     // what files are for: a number from USES, or null for all
    #folder = null;      // { source, path }
    #results = [];
    #shown = 0;
    #job = null;         // indexing or making previews
    #selected = null;
    #open = new Set();
    #temporary = new Set();

    /* ---------- Window ---------- */

    async _renderHTML() {
      if (this.#ui) return this.#ui.root;
      const ui = (this.#ui = {});
      ui.query = el("input", { type: "search", placeholder: "Search, for example: walnut table -broken", autocomplete: "off" });
      let timer;
      ui.query.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => this.#search(), 200); });
      ui.query.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); clearTimeout(timer); this.#search(); } });
      ui.kind = el("select", { title: "Type of file", onchange: () => { this.#kinds = Number(ui.kind.value); this.#drawUses(); this.#search(); } });
      ui.use = el("select", { title: "What the file is for, guessed from its folder and name", onchange: () => { this.#purpose = ui.use.value === "" ? null : Number(ui.use.value); this.#search(); } });
      ui.unique = el("input", { type: "checkbox", onchange: () => this.#search() });
      ui.pick = el("p", { className: "sm-pick" });
      ui.tree = el("nav", { className: "sm-tree" });
      ui.count = el("span");
      ui.grid = el("div", { className: "sm-grid" });
      ui.end = el("div", { className: "sm-end" });
      ui.scroll = el("div", { className: "sm-scroll" }, ui.grid, ui.end);
      ui.details = el("aside", { className: "sm-details" });
      ui.progress = el("span", { className: "sm-progress" });
      ui.stop = button("Stop", "fa-stop", () => this.#job?.abort());
      ui.check = button("Check for new files", "fa-rotate", () => this.#index(), "Checks the chosen folder, or everything if none is chosen");
      ui.previews = button("Make previews", "fa-images", () => this.#makePreviews(), "Makes previews for everything listed, ahead of time");
      ui.setup = button("", "fa-gear", () => this.#setup(), "Choose which folders to index");
      ui.root = el("div", { className: "sm-root" },
        ui.pick,
        el("header", {}, ui.query, ui.kind, ui.use, el("label", { title: "Shows files with the same name only once" }, ui.unique, " Hide duplicates")),
        el("main", {}, ui.tree, ui.scroll, ui.details),
        el("footer", {}, ui.count, ui.progress, ui.stop, ui.previews, ui.check, ui.setup));

      this.pageWatcher = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) this.#more(); }, { root: ui.scroll, rootMargin: "600px" });
      this.pageWatcher.observe(ui.end);
      this.cardWatcher = new IntersectionObserver(entries => { for (const e of entries) this.#cardSeen(e.target, e.isIntersecting); }, { root: ui.scroll, rootMargin: "200px" });
      return ui.root;
    }

    _replaceHTML(result, content) { if (result.parentElement !== content) content.replaceChildren(result); }

    _onClose(options) {
      super._onClose(options);
      this.#pick = null; // a later search must not fill in a field that has gone
      this.#ui?.details.replaceChildren(); // stops any sound or video
      this.#selected = null;
    }

    async #start() {
      const ui = this.#ui;
      ui.pick.hidden = !this.#pick;
      ui.pick.textContent = this.#pick ? "Choosing a file: click one, then Use this file. Double-click also works." : "";
      const choices = [["All types", 7], ["Images", KIND.image], ["Videos", KIND.video], ["Images and videos", KIND.image | KIND.video], ["Sounds", KIND.audio]];
      const allowed = this.#pick?.kinds ?? 7;
      ui.kind.replaceChildren(...choices.filter(([, k]) => (k & allowed) === k).map(([label, k]) => el("option", { value: k }, label)));
      if ((this.#kinds & allowed) !== this.#kinds) this.#kinds = allowed;
      ui.kind.value = String(this.#kinds);
      this.#drawUses();
      this.#busy(this.#job);
      if (!library) ui.count.textContent = "Loading the index...";
      ui.query.focus();
      try {
        await load();
      } catch (err) {
        console.error("simple-media |", err);
        ui.count.textContent = err.message;
        return;
      }
      this.#drawTree();
      this.#search();
    }

    /** Offer only the uses that fit the chosen type of file: no Music among images. */
    #drawUses() {
      const choices = USES.map((u, i) => [u.label, i + 1, u.kinds]).filter(([, , k]) => k & this.#kinds);
      if (this.#purpose && !choices.some(([, n]) => n === this.#purpose)) this.#purpose = null;
      this.#ui.use.replaceChildren(el("option", { value: "" }, "All content"),
        ...choices.map(([label, n]) => el("option", { value: n }, label)), el("option", { value: OTHER }, "Other"));
      this.#ui.use.value = this.#purpose === null ? "" : String(this.#purpose);
    }

    /* ---------- Folders ---------- */

    #drawTree() {
      const { tree } = this.#ui;
      const row = (node, label, depth) => {
        const key = `${node.source}:${node.path}`;
        const kids = [...node.children.values()];
        const item = el("div", { className: "sm-branch" });
        const isOpen = this.#open.has(key);
        const arrow = el("button", { type: "button", className: "sm-arrow", title: isOpen ? "Close" : "Open", onclick: () => {
          if (isOpen) this.#open.delete(key); else this.#open.add(key);
          const top = tree.scrollTop;
          this.#drawTree();
          tree.scrollTop = top;
        } }, icon(isOpen ? "fa-caret-down" : "fa-caret-right"));
        if (!kids.length) arrow.style.visibility = "hidden";
        const chosen = this.#folder ? this.#folder.source === node.source && this.#folder.path === node.path : false;
        const name = el("button", { type: "button", className: `sm-folder${chosen ? " active" : ""}`, title: node.path || label, onclick: () => {
          this.#folder = { source: node.source, path: node.path };
          this.#drawTree();
          this.#search();
        } }, el("span", {}, label), el("small", {}, NUMBER.format(node.count)));
        const line = el("div", { className: "sm-line" }, arrow, name);
        line.style.paddingLeft = `${depth * 12}px`;
        item.append(line);
        if (isOpen) for (const kid of kids) item.append(row(kid, kid.name, depth + 1));
        return item;
      };
      const all = el("button", { type: "button", className: `sm-folder${this.#folder ? "" : " active"}`, onclick: () => { this.#folder = null; this.#drawTree(); this.#search(); } },
        el("span", {}, "Everything"), el("small", {}, NUMBER.format(library.size)));
      const top = tree.scrollTop;
      const branches = this.#roots.map(node => row(node, SOURCES[node.source] ?? node.source, 0));
      tree.replaceChildren(all, ...branches);
      tree.scrollTop = top;
    }

    #treeOf = null;
    #rootList = [];
    get #roots() {
      if (this.#treeOf !== library) {
        this.#treeOf = library;
        this.#rootList = [...library.tree().values()];
        for (const node of this.#rootList) this.#open.add(`${node.source}:`);
      }
      return this.#rootList;
    }

    /* ---------- Results ---------- */

    #search() {
      if (!library) return;
      const ui = this.#ui;
      this.#results = library.search({ query: ui.query.value, kinds: this.#kinds, use: this.#purpose, unique: ui.unique.checked, ...(this.#folder ?? {}) });
      this.#shown = 0;
      for (const card of ui.grid.children) cancel(card);
      this.cardWatcher.disconnect();
      for (const url of this.#temporary) URL.revokeObjectURL(url);
      this.#temporary.clear();
      ui.grid.replaceChildren();
      ui.scroll.scrollTop = 0;
      if (!library.size) {
        ui.count.textContent = "Nothing is indexed yet";
        ui.end.replaceChildren(el("p", {}, "Index your files once, and every world with this module on can use them."), button("Choose folders and index", "fa-folder-tree", () => this.#setup()));
        return;
      }
      ui.count.textContent = `${NUMBER.format(this.#results.length)} file${this.#results.length === 1 ? "" : "s"}`;
      ui.end.textContent = this.#results.length ? "" : "Nothing matches. Try fewer words, another folder, or other filters.";
      this.#more();
    }

    #more() {
      const next = this.#results.slice(this.#shown, this.#shown + PAGE);
      if (!next.length) return;
      this.#shown += next.length;
      this.#ui.grid.append(...next.map(id => this.#card(library.file(id))));
      // The watcher only speaks up when the end comes into view, so ask it again.
      this.pageWatcher.unobserve(this.#ui.end);
      this.pageWatcher.observe(this.#ui.end);
    }

    #card(file) {
      const picture = el("div", { className: "sm-picture" }, icon(file.kind === KIND.audio ? "fa-music" : file.kind === KIND.video ? "fa-film" : "fa-image"));
      const card = el("div", { className: "sm-card", tabIndex: 0, draggable: file.kind !== KIND.audio, title: `${file.name}\n${file.folder.path}` }, picture, el("span", {}, file.name));
      if (file.kind === KIND.video) card.classList.add("sm-video");
      card.setAttribute("role", "button");
      card.addEventListener("click", () => this.#select(card, file));
      card.addEventListener("dblclick", () => this.#use(file));
      card.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); this.#select(card, file); } });
      card.addEventListener("dragstart", event => this.#drag(event, file));
      card.addEventListener("dragend", () => this.element?.classList.remove("sm-dragging"));
      card.file = file;
      if (file.kind !== KIND.audio) this.cardWatcher.observe(card);
      return card;
    }

    #cardSeen(card, visible) {
      if (!visible) { if (cancel(card)) card.asked = false; return; }
      if (card.asked) return;
      card.asked = true;
      request(card, card.file, ({ url, temporary }) => {
        if (temporary) {
          if (!card.isConnected) return URL.revokeObjectURL(url);
          this.#temporary.add(url);
        }
        const image = el("img", { src: url, alt: "", draggable: false });
        image.addEventListener("error", () => card.classList.add("sm-broken"));
        card.firstChild.replaceChildren(image);
      }, err => {
        card.classList.add("sm-broken");
        card.title += `\nNo preview: ${err.message}`;
      });
    }

    #select(card, file) {
      this.#selected?.classList.remove("active");
      this.#selected = card;
      card.classList.add("active");
      const size = el("p", {});
      const src = route(file.url);
      let preview;
      if (file.kind === KIND.audio) preview = el("audio", { src, controls: true });
      else if (file.kind === KIND.video) {
        preview = el("video", { src, controls: true, loop: true, muted: true, autoplay: true });
        preview.addEventListener("loadedmetadata", () => { size.textContent = `${preview.videoWidth} x ${preview.videoHeight} pixels`; });
      } else {
        preview = el("img", { src, alt: file.name });
        preview.addEventListener("load", () => { size.textContent = `${preview.naturalWidth} x ${preview.naturalHeight} pixels`; });
      }
      const actions = el("div", { className: "sm-actions" });
      if (this.#pick) actions.append(button("Use this file", "fa-check", () => this.#use(file)));
      actions.append(button("Copy path", "fa-copy", () => this.#copy(file)));
      if (file.kind !== KIND.audio) actions.append(button("Open full size", "fa-expand", () => {
        new foundry.applications.apps.ImagePopout({ src: file.url, window: { title: file.name } }).render({ force: true });
      }, "The window that opens can also show it to your players"));
      actions.append(button("Show its folder", "fa-folder-open", () => {
        this.#folder = { source: file.folder.source, path: file.folder.path };
        let path = "";
        for (const part of file.folder.path.split("/")) { this.#open.add(`${file.folder.source}:${path}`); path = path ? `${path}/${part}` : part; }
        this.#ui.query.value = "";
        this.#drawTree();
        this.#search();
        this.#ui.tree.querySelector(".active")?.scrollIntoView({ block: "center" });
      }));
      this.#ui.details.replaceChildren(el("div", { className: "sm-preview" }, preview), el("strong", {}, file.name), size, el("p", { className: "sm-path" }, file.folder.path), actions);
      if (file.kind !== KIND.audio) this.#ui.details.append(el("p", { className: "sm-hint" }, "Drag it from the list onto the map to place it as a tile."));
    }

    #use(file) {
      if (!this.#pick) return this.#copy(file);
      const { choose } = this.#pick;
      this.#pick = null;
      choose(file.url);
      this.close();
    }

    async #copy(file) {
      await game.clipboard.copyPlainText(file.url);
      ui.notifications.info("Path copied.");
    }

    #drag(event, file) {
      // The same data Foundry's own file window uses, so Foundry places the tile itself.
      event.dataTransfer.setData("text/plain", JSON.stringify({
        type: "Tile", texture: { src: file.url }, fromFilePicker: true, tileSize: game.settings.get("simple-media", "tileSize"), simpleMedia: file.name
      }));
      event.dataTransfer.effectAllowed = "copy";
      setTimeout(() => this.element?.classList.add("sm-dragging"), 0); // let the map under the window take the drop
    }

    /* ---------- Indexing ---------- */

    #busy(job, message) {
      this.#job = job;
      const ui = this.#ui;
      ui.stop.hidden = !job;
      ui.check.disabled = ui.previews.disabled = ui.setup.disabled = !!job;
      if (message !== undefined) ui.progress.textContent = message;
    }

    async #index({ skip = null, everything = false } = {}) {
      if (this.#job) return;
      const job = new AbortController();
      this.#busy(job, "Looking through your folders...");
      let drawn = 0;
      try {
        const current = await readManifest();
        skip ??= current.skip;
        const starts = this.#folder?.path && !everything ? [{ ...this.#folder }] : await roots(skip);
        const result = await scan(starts, skip, {
          signal: job.signal,
          onProgress: ({ checked, waiting, files }) => {
            if (Date.now() - drawn < 200) return;
            drawn = Date.now();
            this.#ui.progress.textContent = `${NUMBER.format(checked)} folders checked, ${NUMBER.format(waiting)} waiting, ${NUMBER.format(files)} files found`;
          }
        });
        this.#ui.progress.textContent = "Saving the index...";
        // Read again just before saving, in case another window changed the index meanwhile.
        const latest = await readManifest();
        let old = [], damaged = false;
        try { old = await readFolders(latest); } catch (err) {
          if (this.#folder?.path && !everything) throw new Error("The index is damaged. Choose Everything, then check again.");
          damaged = true;
          console.warn("simple-media |", err.message);
        }
        const before = old.reduce((n, f) => n + f.names.length, 0);
        const whole = !(this.#folder?.path && !everything);
        manifest = await save({ ...latest, skip }, merge(old, result, starts, whole), { rewrite: damaged });
        library = new Library(await readFolders(manifest));
        const change = library.size - before;
        let message = `Up to date: ${NUMBER.format(library.size)} files`;
        if (before && change) message += ` (${change > 0 ? "+" : ""}${NUMBER.format(change)})`;
        if (result.failed.length) message += `. ${result.failed.length} folder(s) could not be opened; F12 lists them`;
        this.#busy(null, message);
        if (this.#folder && !library.folders.some(f => f.source === this.#folder.source && isInside(f.path, this.#folder.path))) this.#folder = null;
        this.#drawTree();
        this.#search();
      } catch (err) {
        const stopped = err.name === "AbortError";
        if (!stopped) console.error("simple-media |", err);
        this.#busy(null, stopped ? "Stopped. The index was not changed." : `Not saved: ${err.message}`);
      }
    }

    async #setup() {
      if (this.#job) return;
      let current, folders;
      try {
        [current, folders] = await Promise.all([readManifest(), topFolders()]);
      } catch (err) {
        ui.notifications.error(`Simple Media: ${err.message}`);
        return;
      }
      const body = el("div", {}, el("p", {}, "Tick the folders to index. Folders you add later are included automatically."));
      for (const path of folders) {
        const box = el("input", { type: "checkbox", name: "folder", value: path });
        box.toggleAttribute("checked", !current.skip.includes(path));
        body.append(el("label", { className: "sm-choice" }, box, ` ${path}`));
      }
      const extra = el("textarea", { name: "extra", rows: 3, placeholder: "modules/some-module" });
      extra.append(current.skip.filter(s => !folders.includes(s)).join("\n"));
      body.append(el("p", {}, "Folders inside those to leave out, one per line:"), extra);
      const content = el("div");
      content.append(body);
      const answer = await DialogV2.wait({
        window: { title: "Simple Media: folders to index" }, position: { width: 460 }, content, rejectClose: false,
        buttons: [
          { action: "go", label: "Index now", icon: "fa-solid fa-magnifying-glass", default: true, callback: (_event, target) => ({
            skip: [...target.form.querySelectorAll('[name="folder"]')].filter(b => !b.checked).map(b => b.value)
              .concat(target.form.querySelector('[name="extra"]').value.split("\n").map(s => s.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean))
          }) },
          { action: "cancel", label: "Cancel", icon: "fa-solid fa-xmark" }
        ]
      });
      if (answer?.skip) this.#index({ skip: answer.skip, everything: true });
    }

    async #makePreviews() {
      if (this.#job || !this.#results.length) return;
      const lib = library, list = this.#results;
      const content = el("div");
      content.append(
        el("p", {}, `Make previews for the ${NUMBER.format(list.length)} files listed now?`),
        el("p", {}, "This is optional, because previews are also made as you scroll. Each one takes a few kilobytes of disk space, and a large list can take hours. You can stop at any time and carry on later."));
      if (!await DialogV2.confirm({ window: { title: "Simple Media: make previews" }, content, rejectClose: false })) return;
      const job = new AbortController();
      this.#busy(job, "Making previews...");
      let drawn = 0;
      const { done, failed } = await makeMany(list.map(id => () => lib.file(id)), {
        signal: job.signal,
        onProgress: ({ done, total }) => {
          if (Date.now() - drawn < 300) return;
          drawn = Date.now();
          this.#ui.progress.textContent = `Previews: ${NUMBER.format(done)} of ${NUMBER.format(total)}`;
        }
      });
      this.#busy(null, `${job.signal.aborted ? "Stopped after" : "Finished"} ${NUMBER.format(done)} files${failed ? `, ${NUMBER.format(failed)} without a preview` : ""}`);
    }
  };
}
