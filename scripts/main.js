import { KIND } from "./library.js";
import { defineBrowser, pixelsPerSquare } from "./browser.js";
import { route } from "./storage.js";

const ID = "simple-media";
const TITLE = "Simple Media";
const PICKER_KINDS = {
  image: KIND.image, graphics: KIND.image, texture: KIND.image | KIND.video, video: KIND.video,
  imagevideo: KIND.image | KIND.video, audio: KIND.audio, any: 7
};
let Browser = null;

const open = options => {
  if (!game.user.isGM) return ui.notifications.warn("Simple Media is for the GM.");
  return Browser.open(options);
};

Hooks.once("init", () => {
  Browser = defineBrowser();
  game.settings.register(ID, "tileSize", {
    name: "Pixels per square", scope: "client", config: true, type: Number, default: 200,
    hint: "How large a picture's squares are when you drag it onto a map. Used only when the file name doesn't give a size such as 3x2. Forgotten Adventures art uses 200."
  });
  game.keybindings.register(ID, "open", {
    name: "Open Simple Media", editable: [{ key: "KeyM", modifiers: ["Shift"] }], restricted: true,
    onDown: () => { open(); return true; }
  });
  game.modules.get(ID).api = { open };
});

Hooks.on("getSceneControlButtons", controls => {
  if (!game.user.isGM) return;
  for (const layer of ["tokens", "tiles"]) {
    const tools = controls[layer]?.tools;
    if (!tools) continue;
    tools[ID] = {
      name: ID, title: TITLE, icon: "fa-solid fa-photo-film", button: true, visible: true,
      order: Math.max(0, ...Object.values(tools).map(t => t.order ?? 0)) + 1,
      onChange: () => open()
    };
  }
});

const makeButton = (label, onclick) => {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "sm-open";
  const i = document.createElement("i");
  i.className = "fa-solid fa-photo-film";
  b.append(i, ` ${label}`);
  b.addEventListener("click", onclick);
  return b;
};

/** A world with no scenes has no scene controls, so there is a button in the Scenes tab too. */
Hooks.on("renderSceneDirectory", (_app, element) => {
  if (!game.user.isGM || element.querySelector(".sm-open")) return;
  element.querySelector(".header-actions")?.append(makeButton(TITLE, () => open()));
});

/** Search from any of Foundry's own file windows. */
Hooks.on("renderFilePicker", (app, element) => {
  const kinds = PICKER_KINDS[app.type];
  if (!game.user.isGM || !kinds || element.querySelector(".sm-open")) return;
  const choose = path => {
    if (app.field) {
      app.field.value = path;
      app.field.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    }
    app.callback?.(path, app);
    app.close();
  };
  (element.querySelector("footer") ?? element.querySelector(".window-content") ?? element)
    .prepend(makeButton("Search with Simple Media", () => open({ pick: { kinds, choose } })));
});

async function naturalSize(src) {
  const isVideo = /\.(webm|mp4|m4v|ogv)$/i.test(src);
  const media = document.createElement(isVideo ? "video" : "img");
  await new Promise((resolve, reject) => {
    media.addEventListener(isVideo ? "loadedmetadata" : "load", resolve, { once: true });
    media.addEventListener("error", reject, { once: true });
    media.src = route(src);
  });
  return isVideo ? [media.videoWidth, media.videoHeight] : [media.naturalWidth, media.naturalHeight];
}

/** Work out the right size first, then hand the drop back to Foundry. */
Hooks.on("dropCanvasData", (canvas, data, event) => {
  if (!data.simpleMedia || !event || typeof canvas.tiles?._onDropData !== "function") return;
  const { simpleMedia: name, ...tile } = data;
  naturalSize(tile.texture.src)
    .then(([width, height]) => { tile.tileSize = pixelsPerSquare(name, width, height, tile.tileSize); }, () => {})
    .then(() => canvas.tiles._onDropData(event, tile))
    .catch(err => { console.error(`${ID} |`, err); ui.notifications.error(`Simple Media could not place ${name}.`); });
  return false;
});
