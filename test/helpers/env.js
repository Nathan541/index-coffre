"use strict";
// Faux Obsidian et faux coffre pour tester le module sans Obsidian.

const path = require("node:path");
const Module = require("node:module");

const yamlRegistry = new Map();
const notices = [];

class TAbstractFile {
  constructor(p) {
    this.path = p;
    const i = p.lastIndexOf("/");
    this.name = i === -1 ? p : p.slice(i + 1);
  }
}
class TFolder extends TAbstractFile {}
class TFile extends TAbstractFile {
  constructor(p, stat) {
    super(p);
    const dot = this.name.lastIndexOf(".");
    this.basename = dot > 0 ? this.name.slice(0, dot) : this.name;
    this.extension = dot > 0 ? this.name.slice(dot + 1) : "";
    this.stat = stat || { ctime: 0, mtime: 0, size: 0 };
    const folder = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "/";
    this.parent = new TFolder(folder);
  }
}

class Events {
  constructor() {
    this.handlers = {};
  }
  on(name, cb) {
    const list = (this.handlers[name] = this.handlers[name] || []);
    list.push(cb);
    return { off: () => list.splice(list.indexOf(cb), 1) };
  }
  trigger(name, ...args) {
    for (const cb of (this.handlers[name] || []).slice()) cb(...args);
  }
  count(name) {
    return (this.handlers[name] || []).length;
  }
}

class Plugin {
  constructor(app, manifest) {
    this.app = app;
    this.manifest = manifest;
    this._events = [];
    this.commands = [];
  }
  registerEvent(ref) {
    this._events.push(ref);
  }
  addCommand(cmd) {
    this.commands.push(cmd);
  }
  registerMarkdownCodeBlockProcessor() {}
  // Panneau « Propriétés du fichier » (0.13.0) : enregistré mais jamais ouvert dans les tests.
  registerView() {}
  registerDomEvent() {}
  register() {}
  async loadData() {
    return null;
  }
  async saveData() {}
  async unload() {
    if (this.onunload) this.onunload();
    for (const ref of this._events) ref.off();
    this._events = [];
  }
}

class MarkdownRenderChild {
  constructor(el) {
    this.containerEl = el;
  }
}

// Vue d'Obsidian (panneau « Propriétés du fichier », 0.13.0) : seul l'héritage est nécessaire au chargement.
class ItemView {
  constructor(leaf) {
    this.leaf = leaf;
  }
}

class Notice {
  constructor(msg) {
    notices.push(String(msg));
  }
}

// Comme Obsidian : tags du frontmatter et du texte, avec « # ».
function getAllTags(cache) {
  const out = [];
  const fm = cache.frontmatter || {};
  for (const key of ["tags", "tag"]) {
    const v = fm[key];
    const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : [];
    for (const t of list) if (t) out.push(t.startsWith("#") ? t : `#${t}`);
  }
  for (const t of cache.tags || []) out.push(t.tag);
  return out;
}

// parseYaml : les tests déclarent le texte et l'objet attendu (le vrai analyseur est celui d'Obsidian).
function parseYaml(text) {
  if (!yamlRegistry.has(text)) throw new Error("YAML invalide");
  return JSON.parse(JSON.stringify(yamlRegistry.get(text)));
}

// Écriture YAML des tests : du JSON sur une ligne, relu par parseYaml.
function stringifyYaml(value) {
  const text = `${JSON.stringify(value)}`;
  yamlRegistry.set(text, value);
  return `${text}\n`;
}

// Liste de valeurs sous un champ (panneau des propriétés, 0.20.0) : seul l'héritage est nécessaire au chargement.
class AbstractInputSuggest {}

const obsidian = { Plugin, AbstractInputSuggest, Notice, MarkdownRenderChild, ItemView, TFile, TFolder, TAbstractFile, getAllTags, parseYaml, stringifyYaml, __notices: notices };

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "obsidian") return obsidian;
  return originalLoad.call(this, request, parent, isMain);
};
globalThis.window = globalThis;
globalThis.document = {};

const IndexPlugin = require(path.resolve(__dirname, "..", "..", "plugin", "main.js"));

// Liens des propriétés d'un en-tête, comme dans le cache d'Obsidian.
function headerLinks(fm) {
  const out = [];
  for (const [key, v] of Object.entries(fm || {})) {
    for (const s of Array.isArray(v) ? v : [v]) {
      const m = typeof s === "string" && /^\[\[([^\]|]+)(\|[^\]]*)?\]\]$/.exec(s);
      if (m) out.push({ key, link: m[1] });
    }
  }
  return out;
}

// Faux coffre : notes déclarées avec leur frontmatter, tags du texte et liens.
// Le cache des liens est recalculé comme le fait Obsidian (résolution par nom de fichier).
class FakeVault extends Events {
  constructor() {
    super();
    this.files = new Map();
    // Dossiers déclarés par les tests (propriétés des dossiers, 0.16.0).
    this.folders = new Map();
    this.contents = new Map();
    this.meta = new Map();
    this.writes = [];
    this.configDir = ".obsidian";
  }
  getFiles() {
    return [...this.files.values()];
  }
  getMarkdownFiles() {
    return this.getFiles().filter((f) => f.extension === "md");
  }
  getAbstractFileByPath(p) {
    return this.files.get(p) || this.folders.get(p) || null;
  }
  // Racine et dossiers avec leur contenu direct, comme Obsidian.
  getAllLoadedFiles() {
    const root = Object.assign(new TFolder("/"), { name: "" });
    const all = [root, ...this.files.values(), ...this.folders.values()];
    const parentOf = (f) => (f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "/");
    for (const d of all) if (d instanceof TFolder) d.children = all.filter((f) => f !== root && parentOf(f) === d.path);
    return all;
  }
  getRoot() {
    return this.getAllLoadedFiles()[0];
  }
  async read(file) {
    return this.contents.get(file.path) || "";
  }
  async cachedRead(file) {
    return this.read(file);
  }
  async create(p, content) {
    if (this.files.has(p)) throw new Error("existe déjà");
    const f = new TFile(p, { ctime: 1, mtime: 1, size: content.length });
    this.files.set(p, f);
    this.contents.set(p, content);
    this.writes.push({ op: "create", path: p });
    this.trigger("create", f);
    return f;
  }
  async modify(file, content) {
    this.contents.set(file.path, content);
    this.writes.push({ op: "modify", path: file.path });
    this.trigger("modify", file);
  }
  async process(file, fn) {
    const before = this.contents.get(file.path) || "";
    const after = fn(before);
    if (after !== before) await this.modify(file, after);
    // Comme Obsidian : l'en-tête relu met à jour les propriétés connues de la note.
    if (after !== before && file.extension === "md") this.reparse(file, after);
    return after;
  }
  reparse(file, text) {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    const fm = m && yamlRegistry.has(m[1]) ? yamlRegistry.get(m[1]) : undefined;
    this.meta.set(file.path, Object.assign({}, this.meta.get(file.path), { frontmatter: fm, frontmatterLinks: headerLinks(fm) }));
    if (this.onReparse) this.onReparse();
  }
}

function linkTargetName(link) {
  return link.split("#")[0].split("|")[0];
}

function createApp() {
  const vault = new FakeVault();
  const mc = new Events();
  mc.resolvedLinks = {};
  mc.unresolvedLinks = {};
  mc.getFileCache = (file) => vault.meta.get(file.path) || null;
  mc.getFirstLinkpathDest = (linkpath, source) => {
    const target = linkTargetName(linkpath);
    if (!target) return null;
    const files = vault.getFiles();
    const exact = files.find((f) => f.path === target || f.path === `${target}.md`);
    if (exact) return exact;
    const byName = files.filter((f) => f.basename === target || f.name === target).sort((a, b) => (a.path < b.path ? -1 : 1));
    return byName[0] || null;
  };
  const layout = [];
  const app = {
    vault,
    metadataCache: mc,
    plugins: { plugins: {} },
    workspace: {
      ready: false,
      // Événements de l'espace de travail (panneau « Propriétés du fichier », 0.13.0).
      _events: new Events(),
      on(name, cb) {
        return this._events.on(name, cb);
      },
      getLeavesOfType() {
        return [];
      },
      getActiveFile() {
        return null;
      },
      onLayoutReady(cb) {
        if (this.ready) cb();
        else layout.push(cb);
      },
      triggerLayoutReady() {
        this.ready = true;
        layout.splice(0).forEach((cb) => cb());
      }
    }
  };

  // Recalcule les liens résolus de tout le coffre.
  app.reindex = () => {
    mc.resolvedLinks = {};
    mc.unresolvedLinks = {};
    for (const file of vault.getMarkdownFiles()) {
      const cache = vault.meta.get(file.path) || {};
      const res = {};
      const unres = {};
      const all = [...(cache.links || []), ...(cache.embeds || []), ...(cache.frontmatterLinks || [])];
      for (const l of all) {
        const dest = mc.getFirstLinkpathDest(l.link, file.path);
        if (dest) res[dest.path] = (res[dest.path] || 0) + 1;
        else unres[linkTargetName(l.link)] = (unres[linkTargetName(l.link)] || 0) + 1;
      }
      mc.resolvedLinks[file.path] = res;
      mc.unresolvedLinks[file.path] = unres;
    }
  };

  // note("1 Projets/A.md", { fm: {...}, tags: ["#x"], links: ["B"], embeds: ["img.png"] })
  app.addNote = (p, opts) => {
    const o = opts || {};
    const f = new TFile(p, o.stat || { ctime: 1000, mtime: 2000, size: 10 });
    vault.files.set(p, f);
    vault.contents.set(p, o.text || "");
    const fm = o.fm || null;
    const frontmatterLinks = headerLinks(fm);
    vault.meta.set(p, {
      frontmatter: fm || undefined,
      tags: (o.tags || []).map((tag) => ({ tag })),
      links: (o.links || []).map((link) => ({ link })),
      embeds: (o.embeds || []).map((link) => ({ link })),
      frontmatterLinks
    });
    app.reindex();
    return f;
  };
  app.addFile = (p, content, stat) => {
    const f = new TFile(p, stat || { ctime: 1, mtime: 1, size: String(content || "").length });
    vault.files.set(p, f);
    vault.contents.set(p, content || "");
    app.reindex();
    return f;
  };
  app.addFolder = (p) => {
    const parts = p.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join("/");
      if (!vault.folders.has(sub)) vault.folders.set(sub, new TFolder(sub));
    }
    return vault.folders.get(p);
  };
  vault.onReparse = () => app.reindex();
  // Note avec un vrai en-tête dans son texte : headerNote("A.md", { statut: "x" }, "Texte")
  app.headerNote = (p, fm, body) => {
    const yaml = JSON.stringify(fm);
    yamlRegistry.set(yaml, fm);
    return app.addNote(p, { fm, text: `---\n${yaml}\n---\n${body}` });
  };
  app.addBase = (p, yamlText, config) => {
    yamlRegistry.set(yamlText, config);
    return app.addFile(p, yamlText);
  };
  app.removeFile = (p) => {
    const f = vault.files.get(p);
    vault.files.delete(p);
    vault.contents.delete(p);
    vault.meta.delete(p);
    app.reindex();
    return f;
  };
  return app;
}

async function loadPlugin(app, options) {
  const plugin = new IndexPlugin(app, { id: "index-coffre", version: "0.1.0" });
  await plugin.onload();
  plugin.delayMs = (options && options.delayMs) || 20;
  return plugin;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { obsidian, IndexPlugin, internals: IndexPlugin.__internals, createApp, loadPlugin, sleep, notices };
