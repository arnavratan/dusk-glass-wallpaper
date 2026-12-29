/* Dusk Glass Wallpaper
   Sets the wallpaper behind the Dusk Glass theme and, from the picture itself, works out
   matching accent colours and how much extra glass the text needs to stay readable. */
const { Plugin, PluginSettingTab, Setting, Notice, FuzzySuggestModal, TFile, Platform, normalizePath } = require("obsidian");

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "svg"]);
const MIME = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  gif: "image/gif", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml",
};
const DEFAULTS = {
  paths: { desktop: "", phone: "" }, // one wallpaper per kind of device
  folder: "Wallpapers",
  maxSize: 2560,
  matchColours: true,
  readability: true,
  cache: {}, // per wallpaper slot: { key, hasColour, accent, accent2, link, readable, dimBoost }
};
const SLOTS = [["desktop", "Desktop and tablet"], ["phone", "Phone"]];

/* ---------- Picture analysis (pure functions, no Obsidian needed) ---------- */

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return [h, s, l];
}

function hslToHex(h, s, l) {
  h = ((h % 360) + 360) % 360; s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = (x) => Math.round(x * 255).toString(16).padStart(2, "0");
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`;
}

const hueDist = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/* data: RGBA bytes of a small copy of the wallpaper. Returns the three accent colours (pastel,
   tuned for a dark interface), how bright the picture is, and the glass it needs. */
function analyseImageData(data, count) {
  const BUCKETS = 24;
  const weight = new Array(BUCKETS).fill(0);
  const vx = new Array(BUCKETS).fill(0);
  const vy = new Array(BUCKETS).fill(0);
  const lumHist = new Array(64).fill(0);
  let lumSum = 0, seen = 0, vivid = 0;

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    if (data[o + 3] < 128) continue;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    const y = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    lumSum += y; seen++;
    lumHist[Math.min(63, Math.floor(y * 64))]++;
    const [h, s, l] = rgbToHsl(r, g, b);
    if (s < 0.25 || l < 0.15 || l > 0.88) continue;
    const w = s * (1 - Math.abs(l - 0.5) * 1.4);
    const bi = Math.floor(h / (360 / BUCKETS)) % BUCKETS;
    weight[bi] += w; vivid += w;
    vx[bi] += w * Math.cos((h * Math.PI) / 180);
    vy[bi] += w * Math.sin((h * Math.PI) / 180);
  }
  if (!seen) return null;

  // Brightness: the average, pulled toward the bright areas, since text on a bright patch is what fails.
  let acc = 0, p85 = 1;
  for (let i = 0; i < 64; i++) {
    acc += lumHist[i];
    if (acc >= seen * 0.85) { p85 = (i + 1) / 64; break; }
  }
  const brightness = 0.5 * (lumSum / seen) + 0.5 * p85;
  const readable = brightness <= 0.32 ? 0 : Math.min(94, Math.round(50 + ((brightness - 0.32) / 0.33) * 44));
  const dimBoost = brightness <= 0.38 ? 0 : Math.min(55, Math.round((brightness - 0.38) * 170));

  const out = { brightness, readable, dimBoost, hasColour: false };
  if (vivid < seen * 0.012) return out; // grey picture: keep the theme's own colours

  const score = weight.map((w, i) => w + 0.5 * (weight[(i + 1) % BUCKETS] + weight[(i + BUCKETS - 1) % BUCKETS]));
  const hueOf = (i) => {
    let x = 0, y = 0;
    for (const j of [i - 1, i, i + 1]) { const k = (j + BUCKETS) % BUCKETS; x += vx[k]; y += vy[k]; }
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  };
  const best = (minDist, hues, floor) => {
    let bi = -1;
    for (let i = 0; i < BUCKETS; i++) {
      if (score[i] < floor) continue;
      const h = hueOf(i);
      if (hues.some((x) => hueDist(h, x) < minDist)) continue;
      if (bi < 0 || score[i] > score[bi]) bi = i;
    }
    return bi < 0 ? null : hueOf(bi);
  };
  const top = Math.max(...score);
  const h1 = best(0, [], top);
  const h2 = best(40, [h1], top * 0.2) ?? (h1 + 115) % 360;
  const h3 = best(40, [h1, h2], top * 0.12) ?? (h1 + 285) % 360;
  out.hasColour = true;
  out.accent = hslToHex(h1, 70, 76);
  out.accent2 = hslToHex(h2, 82, 78);
  out.link = hslToHex(h3, 70, 75);
  return out;
}

/* ---------- Image picker (files in the uploads folder only) ---------- */

class FolderImageModal extends FuzzySuggestModal {
  constructor(plugin, files, slot) {
    super(plugin.app);
    this.plugin = plugin;
    this.files = files;
    this.slot = slot;
    this.setPlaceholder("Choose a wallpaper");
  }
  getItems() { return this.files; }
  getItemText(f) { return f.name; }
  renderSuggestion(item, el) {
    const f = item.item;
    el.addClass("dg-wp-suggestion");
    const img = el.createEl("img", { attr: { src: this.app.vault.getResourcePath(f), loading: "lazy" } });
    img.addClass("dg-wp-suggestion-image");
    el.createSpan({ text: f.name });
  }
  onChooseItem(f) { this.plugin.setPath(f.path, this.slot); }
}

/* ---------- Plugin ---------- */

module.exports = class DuskGlassWallpaper extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULTS, saved);
    this.settings.paths = Object.assign({ desktop: "", phone: "" }, saved.paths);
    // Earlier versions kept a single wallpaper and a single cache entry: they become the desktop one.
    if (saved.path && !this.settings.paths.desktop) this.settings.paths.desktop = saved.path;
    delete this.settings.path;
    this.settings.cache = saved.cache && !saved.cache.key ? saved.cache : {};
    if (saved.cache && saved.cache.key) this.settings.cache.desktop = saved.cache;
    this.addSettingTab(new WallpaperTab(this.app, this));

    this.addCommand({ id: "upload", name: "Upload new wallpaper from device", callback: () => this.pickFile() });
    this.addCommand({ id: "choose", name: "Choose wallpaper from vault folder", callback: () => this.chooseFromFolder() });

    this.registerEvent(this.app.vault.on("modify", (f) => { if (this.usesPath(f.path)) this.apply(); }));
    this.registerEvent(this.app.vault.on("rename", (f, old) => {
      for (const [slot] of SLOTS) if (this.settings.paths[slot] === old) this.setPath(f.path, slot);
    }));
    this.registerEvent(this.app.vault.on("delete", (f) => {
      for (const [slot] of SLOTS) if (this.settings.paths[slot] === f.path) this.setPath("", slot);
    }));
    this.app.workspace.onLayoutReady(() => this.apply());
  }

  onunload() { this.clearVars(); }

  save() { return this.saveData(this.settings); }

  /* This device's slot: phones have their own wallpaper, everything else uses the desktop one. */
  slot() { return Platform.isPhone ? "phone" : "desktop"; }

  /* The slot actually shown on this device: a phone with no wallpaper of its own shows the desktop one. */
  shownSlot() {
    const s = this.slot();
    return this.settings.paths[s] ? s : "desktop";
  }

  usesPath(path) { return !!path && this.settings.paths[this.shownSlot()] === path; }

  async setPath(path, slot = this.slot()) {
    this.settings.paths[slot] = path;
    delete this.settings.cache[slot];
    await this.save();
    await this.apply();
    this.tab && this.tab.display();
  }

  uploadFolder() { return normalizePath((this.settings.folder || DEFAULTS.folder).trim() || DEFAULTS.folder); }

  folderImages() {
    const prefix = this.uploadFolder() + "/";
    return this.app.vault
      .getFiles()
      .filter((f) => f.path.startsWith(prefix) && IMAGE_EXT.has(f.extension.toLowerCase()))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
  }

  chooseFromFolder(slot = this.slot()) {
    const files = this.folderImages();
    if (!files.length) {
      new Notice(`No wallpapers in "${this.uploadFolder()}" yet. Use "Upload new wallpaper from device" first, or put images in that folder.`);
      return;
    }
    new FolderImageModal(this, files, slot).open();
  }

  /* ----- applying ----- */

  clearVars() {
    for (const v of ["--dg-wallpaper", "--dg-auto-accent", "--dg-auto-accent-2", "--dg-auto-link", "--dg-readable", "--dg-dim-boost"]) {
      document.body.style.removeProperty(v);
    }
  }

  async apply() {
    const slot = this.shownSlot();
    const path = this.settings.paths[slot];
    const f = path ? this.app.vault.getAbstractFileByPath(path) : null;
    if (!(f instanceof TFile)) { this.clearVars(); return; }

    const url = this.app.vault.getResourcePath(f).replace(/"/g, "%22");
    document.body.style.setProperty("--dg-wallpaper", `url("${url}")`);

    const key = `${f.path}|${f.stat.mtime}|${f.stat.size}`;
    let cache = this.settings.cache[slot];
    if (!cache || cache.key !== key) {
      try {
        const r = await this.analyse(f);
        cache = r ? { key, ...r } : { key, hasColour: false, readable: 0, dimBoost: 0 };
      } catch (e) {
        console.warn("Dusk Glass Wallpaper: could not analyse the image", e);
        cache = { key, hasColour: false, readable: 0, dimBoost: 0 };
      }
      this.settings.cache[slot] = cache;
      await this.save();
    }
    this.applyAnalysis(cache);
  }

  applyAnalysis(c) {
    const set = (k, v) => (v == null ? document.body.style.removeProperty(k) : document.body.style.setProperty(k, v));
    const colours = this.settings.matchColours && c && c.hasColour;
    set("--dg-auto-accent", colours ? c.accent : null);
    set("--dg-auto-accent-2", colours ? c.accent2 : null);
    set("--dg-auto-link", colours ? c.link : null);
    const read = this.settings.readability && c;
    set("--dg-readable", read && c.readable ? `${c.readable}%` : null);
    set("--dg-dim-boost", read && c.dimBoost ? `${c.dimBoost}%` : null);
  }

  async analyse(file) {
    const buf = await this.app.vault.readBinary(file);
    const url = URL.createObjectURL(new Blob([buf], { type: MIME[file.extension.toLowerCase()] || "image/jpeg" }));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const scale = 96 / Math.max(img.naturalWidth || 96, img.naturalHeight || 96);
      const w = Math.max(1, Math.round((img.naturalWidth || 96) * scale));
      const h = Math.max(1, Math.round((img.naturalHeight || 96) * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      return analyseImageData(ctx.getImageData(0, 0, w, h).data, w * h);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /* ----- uploading ----- */

  pickFile(slot = this.slot()) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.addClass("dg-wp-file-input");
    input.onchange = () => {
      const file = input.files && input.files[0];
      input.remove();
      if (file) this.importFile(file, slot);
    };
    input.addEventListener("cancel", () => input.remove());
    document.body.appendChild(input);
    input.click();
  }

  /* Shrinks very large photos so blurred panes stay smooth, especially on a phone. */
  async downscale(file) {
    if (file.type === "image/svg+xml" || file.type === "image/gif") return file;
    let bitmap;
    try { bitmap = await createImageBitmap(file); } catch (e) { return file; }
    const max = Number(this.settings.maxSize) || 2560;
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size < 4e6 && file.type === "image/jpeg") { bitmap.close && bitmap.close(); return file; }
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close && bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    return blob || file;
  }

  async ensureFolder(path) {
    let cur = "";
    for (const part of path.split("/")) {
      cur = cur ? `${cur}/${part}` : part;
      if (!(await this.app.vault.adapter.exists(cur))) await this.app.vault.createFolder(cur);
    }
  }

  /* Every upload is kept as its own file in the uploads folder; nothing is overwritten or deleted. */
  async importFile(file, slot = this.slot()) {
    try {
      const blob = await this.downscale(file);
      const data = await blob.arrayBuffer();
      const ext = blob.type === "image/jpeg" ? "jpg"
        : ((file.name.split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "") || "png");
      const folder = this.uploadFolder();
      await this.ensureFolder(folder);

      const d = new Date();
      const p2 = (n) => String(n).padStart(2, "0");
      const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
      let path = normalizePath(`${folder}/wallpaper-${slot}-${stamp}.${ext}`);
      for (let n = 2; this.app.vault.getAbstractFileByPath(path); n++) {
        path = normalizePath(`${folder}/wallpaper-${slot}-${stamp}-${n}.${ext}`);
      }
      await this.app.vault.createBinary(path, data);
      await this.setPath(path, slot);
      new Notice(`Wallpaper saved to ${path}`);
    } catch (e) {
      console.error("Dusk Glass Wallpaper:", e);
      new Notice("Could not use that image: " + (e && e.message ? e.message : e));
    }
  }
};

/* ---------- Settings ---------- */

class WallpaperTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    plugin.tab = this;
  }

  display() {
    const { containerEl: el } = this;
    const p = this.plugin;
    el.empty();

    new Setting(el)
      .setName("Wallpapers")
      .setDesc("The desktop and the phone each have their own wallpaper. This device shows the one marked \"this device\". A phone with no wallpaper of its own shows the desktop one.")
      .setHeading();

    for (const [slot, label] of SLOTS) {
      const path = p.settings.paths[slot];
      const file = path ? p.app.vault.getAbstractFileByPath(path) : null;
      const here = p.slot() === slot ? " (this device)" : "";
      const cur = new Setting(el)
        .setName(label + here)
        .setDesc(path ? path : "None chosen." + (slot === "phone" ? " The desktop wallpaper is used." : " The theme's built-in dusk forest is showing."));
      if (file instanceof TFile) {
        const img = cur.controlEl.createEl("img", { attr: { src: p.app.vault.getResourcePath(file) } });
        img.addClass("dg-wp-preview", slot === "phone" ? "is-phone-slot" : "is-desktop-slot");
      }
      new Setting(el)
        .setName("Upload new")
        .setDesc("Pick a picture from this device. It is resized if very large and saved in the uploads folder. Earlier uploads are kept.")
        .addButton((b) => b.setButtonText("Upload image").setCta().onClick(() => p.pickFile(slot)))
        .addButton((b) => b.setButtonText("Choose from folder").onClick(() => p.chooseFromFolder(slot)))
        .addButton((b) => b.setButtonText("Remove").setDisabled(!path).onClick(() => p.setPath("", slot)));
    }

    new Setting(el).setName("Colours and readability").setHeading();

    const c = p.settings.cache[p.shownSlot()];
    const sw = new Setting(el)
      .setName("Match colours to the wallpaper")
      .setDesc("Picks the accent, second accent and link colours (and with them the headings) from the picture. A colour chosen in Style Settings always wins over these.")
      .addToggle((t) => t.setValue(p.settings.matchColours).onChange(async (v) => {
        p.settings.matchColours = v;
        await p.save();
        p.applyAnalysis(p.settings.cache[p.shownSlot()]);
        this.display();
      }));
    if (p.settings.matchColours && c && c.hasColour) {
      for (const col of [c.accent, c.accent2, c.link]) {
        const dot = sw.controlEl.createSpan({ cls: "dg-wp-swatch" });
        dot.style.setProperty("--dg-wp-swatch", col);
      }
    }

    new Setting(el)
      .setName("Keep text readable on bright wallpapers")
      .setDesc("Text stays white-ish. On a bright picture, the panes are made darker and the wallpaper is dimmed just enough to keep it clear. Dark wallpapers are left alone.")
      .addToggle((t) => t.setValue(p.settings.readability).onChange(async (v) => {
        p.settings.readability = v;
        await p.save();
        p.applyAnalysis(p.settings.cache[p.shownSlot()]);
      }));

    new Setting(el)
      .setName("Re-detect from the wallpaper")
      .setDesc("Runs the colour and brightness check again for the wallpaper this device shows.")
      .addButton((b) => b.setButtonText("Re-detect").onClick(async () => {
        delete p.settings.cache[p.shownSlot()];
        await p.apply();
        this.display();
      }));

    new Setting(el).setName("Uploads").setHeading();

    new Setting(el)
      .setName("Uploads folder")
      .setDesc("Where uploaded wallpapers are saved, and where \"Choose wallpaper from vault folder\" looks.")
      .addText((t) => t.setPlaceholder("Wallpapers").setValue(p.settings.folder).onChange(async (v) => {
        p.settings.folder = v.trim() || DEFAULTS.folder;
        await p.save();
      }));

    new Setting(el)
      .setName("Largest side when resizing")
      .setDesc("Bigger keeps more detail, smaller keeps scrolling smooth on a phone.")
      .addDropdown((d) => d
        .addOption("1920", "1920 px").addOption("2560", "2560 px").addOption("3840", "3840 px")
        .setValue(String(p.settings.maxSize))
        .onChange(async (v) => { p.settings.maxSize = Number(v); await p.save(); }));

    el.createEl("p", {
      text: "Dimming, pane opacity, blur and colour overrides are in Settings, Style Settings, Dusk Glass.",
      cls: "setting-item-description",
    });
  }
}

module.exports.analyseImageData = analyseImageData;
