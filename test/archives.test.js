"use strict";
// Archivage par la propriété « état » (0.19.0) : règles, retour automatique, choix faits à la main, affichage.

const test = require("node:test");
const assert = require("node:assert/strict");
const { internals: I, createApp, loadPlugin } = require("./helpers/env");

const META = I.META_DEFAULT_PATH;
const DAY = 24 * 3600 * 1000;
const ago = (days) => Date.now() - days * DAY;
const OLD = { ctime: ago(300), mtime: ago(90), size: 5 };
const RECENT = { ctime: ago(300), mtime: ago(10), size: 5 };
const NEW = { ctime: ago(2), mtime: ago(2), size: 0 };
const ARCHIVE = { "état": "Archivé" };

// files : { chemin: { stat, text, links } } ou stat seul.
async function vault(files, meta) {
  const app = createApp();
  app.workspace.trigger = (name, ...args) => app.workspace._events.trigger(name, ...args);
  for (const [p, given] of Object.entries(files)) {
    const o = Object.assign({}, given, { stat: Object.assign({}, given.stat) });
    if (p.includes("/")) app.addFolder(p.slice(0, p.lastIndexOf("/")));
    if (p.endsWith(".md")) app.addNote(p, o);
    else app.addFile(p, "x", o.stat);
  }
  app.addFolder("3 Ressources");
  app.addFile(META, JSON.stringify(Object.assign({ proprietes_des_notes: "json", notes_exclues: ["3 Ressources/Modèles", "3 Ressources/Mémoire"], fichiers: { "témoin.pdf": { resume: "x" } }, dossiers: {} }, meta)));
  app.vault.getAllLoadedFiles = () => {
    const all = [...app.vault.files.values(), ...app.vault.folders.values()];
    for (const d of app.vault.folders.values()) d.children = all.filter((f) => f.path !== d.path && f.path.slice(0, Math.max(0, f.path.lastIndexOf("/"))) === d.path);
    return all;
  };
  const plugin = await loadPlugin(app);
  await plugin.refreshMeta();
  const json = () => JSON.parse(app.vault.contents.get(META));
  return {
    app,
    plugin,
    json,
    at: (p) => app.vault.getAbstractFileByPath(p),
    check: () => plugin.checkArchives(),
    motifs: () => Object.fromEntries(Object.entries(json().archives || {}).map(([p, m]) => [p, m.motif || m.mode])),
    touch: (p, ms) => (app.vault.files.get(p).stat.mtime = ms || Date.now() + 5000)
  };
}

test("ancienneté : notes et fichiers de plus de 2 mois, sauf dans les dossiers protégés", async () => {
  const v = await vault({
    "1 Projets/A/vieux.pdf": { stat: OLD },
    "1 Projets/A/recent.pdf": { stat: RECENT },
    "1 Projets/A/vieille.md": { stat: OLD, text: "a" },
    "1 Projets/A/donnees.json": { stat: OLD },
    "5 À trier/v.md": { stat: OLD, text: "b" },
    "00 Boîte de réception/v.md": { stat: OLD, text: "c" },
    "2 Domaines/Aréa/v.pdf": { stat: OLD },
    "2 Domaines/Aréa/Cours/v.md": { stat: OLD, text: "d" },
    "3 Ressources/Modèles/v.md": { stat: OLD, text: "e" },
    "3 Ressources/Mémoire/v.md": { stat: OLD, text: "f" }
  });
  const texts = new Map(v.app.vault.contents);
  await v.check();
  assert.deepEqual(v.motifs(), { "1 Projets/A/vieille.md": "anciennete", "1 Projets/A/vieux.pdf": "anciennete", "5 À trier": "dossier", "5 À trier/v.md": "anciennete" });
  assert.deepEqual(v.json().fichiers["1 Projets/A/vieux.pdf"], ARCHIVE);
  assert.deepEqual(v.json().dossiers["5 À trier"], ARCHIVE);
  for (const [p, t] of texts) if (p !== META) assert.equal(v.app.vault.contents.get(p), t, `${p} n'est pas modifié`);
  const once = v.app.vault.contents.get(META);
  await v.check();
  assert.equal(v.app.vault.contents.get(META), once, "rien à changer au second passage");
  await v.plugin.unload();
});

test("un fichier modifié redevient actif, son dossier aussi, et l'état d'avant revient", async () => {
  const v = await vault(
    { "1 Projets/B/a.md": { stat: OLD, text: "a" }, "1 Projets/B/sous/b.pdf": { stat: OLD }, "1 Projets/actif.md": { stat: RECENT, text: "z" } },
    { fichiers: { "1 Projets/B/a.md": { resume: "r", "état": "En cours" } } }
  );
  const before = v.json();
  await v.check();
  assert.equal(v.motifs()["1 Projets/B"], "dossier");
  assert.equal(v.motifs()["1 Projets/B/sous"], "dossier");
  assert.equal(v.json().fichiers["1 Projets/B/a.md"]["état"], "Archivé");
  assert.ok(v.plugin.isHidden("1 Projets/B/a.md"));
  await v.plugin.releaseArchives();
  assert.equal(Object.keys(v.motifs()).length, 4, "sans modification, rien ne revient");
  v.touch("1 Projets/B/a.md");
  await v.plugin.releaseArchives();
  assert.deepEqual(v.motifs(), { "1 Projets/B/sous": "dossier", "1 Projets/B/sous/b.pdf": "anciennete" });
  v.touch("1 Projets/B/sous/b.pdf");
  await v.plugin.releaseArchives();
  assert.deepEqual(v.json().fichiers, before.fichiers);
  assert.deepEqual(v.json().dossiers, {});
  assert.ok(!v.plugin.isArchived("1 Projets/B/a.md"));
  await v.plugin.unload();
});

test("archive à la main : jamais retirée ; désarchivé à la main : jamais archivé", async () => {
  const v = await vault(
    { "1 Projets/P/a.pdf": { stat: OLD }, "1 Projets/P/b.pdf": { stat: RECENT }, "1 Projets/Q/c.pdf": { stat: OLD }, "1 Projets/Q/d.pdf": { stat: OLD }, "1 Projets/r.pdf": { stat: RECENT }, "1 Projets/r.md": { stat: RECENT, text: "r" } },
    { dossiers: { "1 Projets/P": { "état": "Archivé" } } }
  );
  await v.check();
  assert.deepEqual(v.motifs(), { "1 Projets/Q": "dossier", "1 Projets/Q/c.pdf": "anciennete", "1 Projets/Q/d.pdf": "anciennete" }, "le contenu d'un projet archivé à la main reste tel quel");
  assert.ok(v.plugin.isArchived("1 Projets/P/b.pdf"));
  v.touch("1 Projets/P/a.pdf");
  await v.check();
  assert.equal(v.json().dossiers["1 Projets/P"]["état"], "Archivé");

  await v.plugin.setState(v.at("1 Projets/r.md"), "Archivé");
  v.touch("1 Projets/r.md");
  await v.check();
  assert.equal(v.json().archives["1 Projets/r.md"].mode, "manuel");
  assert.equal(v.json().fichiers["1 Projets/r.md"]["état"], "Archivé");

  await v.plugin.unarchive(v.at("1 Projets/Q"));
  assert.deepEqual(Object.keys(v.motifs()), ["1 Projets/Q", "1 Projets/r.md"]);
  await v.check();
  assert.ok(!v.plugin.isArchived("1 Projets/Q/c.pdf"));

  await v.plugin.unarchive(v.at("1 Projets/P"));
  await v.check();
  assert.ok(!v.plugin.isArchived("1 Projets/P/a.pdf"));
  await v.plugin.unload();
});

test("désarchiver un seul fichier fait revenir son dossier ; état retiré par un autre outil : respecté", async () => {
  const v = await vault({ "1 Projets/Q/c.pdf": { stat: OLD }, "1 Projets/Q/d.pdf": { stat: OLD }, "1 Projets/x.pdf": { stat: RECENT } });
  await v.check();
  await v.plugin.unarchive(v.at("1 Projets/Q/c.pdf"));
  assert.ok(!v.plugin.isArchived("1 Projets/Q/c.pdf"));
  assert.equal(v.json().fichiers["1 Projets/Q/c.pdf"], undefined, "pas de fiche vide laissée derrière");
  assert.deepEqual(v.motifs(), { "1 Projets/Q/c.pdf": "actif", "1 Projets/Q/d.pdf": "anciennete" });
  await v.plugin.editFileMeta((d) => {
    delete d.fichiers["1 Projets/Q/d.pdf"];
  });
  await v.check();
  assert.equal(v.json().archives["1 Projets/Q/d.pdf"].mode, "actif");
  assert.ok(!v.plugin.isArchived("1 Projets/Q/d.pdf"));
  await v.plugin.unload();
});

test("notes vides et pages de catégorie : seulement si elles ne servent à rien", async () => {
  const S = { stat: RECENT, text: "```sommaire\n```\n" };
  const v = await vault(
    {
      "1 Projets/vide.md": { stat: RECENT, text: "\n" },
      "1 Projets/neuve.md": { stat: NEW, text: "" },
      "1 Projets/avec-propriete.md": { stat: RECENT, text: "" },
      "1 Projets/citee.md": { stat: RECENT, text: "" },
      "1 Projets/commentaire.md": { stat: RECENT, text: "%% à faire %%" },
      "1 Projets/pas-telechargee.md": { stat: Object.assign({}, RECENT, { size: 900 }), text: "" },
      "1 Projets/texte.md": { stat: RECENT, text: "voir", links: ["citee"] },
      "2 Domaines/Méthode/Seule.md": S,
      "2 Domaines/Méthode/Citee.md": S,
      "2 Domaines/Méthode/Ecrite.md": { stat: OLD, text: "texte" },
      "2 Domaines/Aréa/Cours/Vide.md": S
    },
    { fichiers: { "1 Projets/vide.md": { "créé": "2026-12-01", sujet: [] }, "1 Projets/avec-propriete.md": { resume: "r" }, "1 Projets/texte.md": { "méthode": ["[[2 Domaines/Méthode/Citee|Citee]]"] }, "2 Domaines/Méthode/Seule.md": { type: "méthode" } } }
  );
  for (const p of ["1 Projets/vide.md", "1 Projets/neuve.md", "1 Projets/avec-propriete.md", "1 Projets/citee.md"]) v.app.vault.files.get(p).stat = Object.assign({}, v.app.vault.files.get(p).stat, { size: v.app.vault.contents.get(p).length });
  await v.check();
  assert.deepEqual(v.motifs(), { "1 Projets/vide.md": "vide", "2 Domaines/Méthode/Seule.md": "categorie" });
  assert.equal(v.json().dossiers["2 Domaines/Méthode"], undefined);
  // Une page de catégorie utilisée de nouveau revient toute seule.
  await v.plugin.setMetaProp(v.at("1 Projets/texte.md"), "méthode", ["[[2 Domaines/Méthode/Seule|Seule]]"]);
  await v.plugin.releaseArchives();
  assert.deepEqual(v.motifs(), { "1 Projets/vide.md": "vide" });
  assert.deepEqual(v.json().fichiers["2 Domaines/Méthode/Seule.md"], { type: "méthode" });
  await v.plugin.unload();
});

test("doublons : la plus récente reste, l'autre revient si la première disparaît", async () => {
  const at = (days) => ({ ctime: ago(100), mtime: ago(days), size: 9 });
  const v = await vault({
    "1 Projets/a.md": { stat: at(20), text: "Même   texte\n" },
    "1 Projets/b.md": { stat: at(5), text: "Même\ntexte" },
    "1 Projets/c.md": { stat: at(5), text: "Même texte." },
    "1 Projets/d1.md": { stat: at(5), text: "Autre" },
    "2 Domaines/Aréa/d2.md": { stat: at(30), text: "Autre" }
  });
  await v.check();
  assert.deepEqual(v.motifs(), { "1 Projets/a.md": "doublon" });
  assert.equal(v.json().archives["1 Projets/a.md"].copie_de, "1 Projets/b.md");
  await v.plugin.renameMeta([{ oldPath: "1 Projets", newPath: "1 P", folder: true }]);
  assert.equal(v.json().archives["1 P/a.md"].copie_de, "1 P/b.md");
  await v.plugin.renameMeta([{ oldPath: "1 P", newPath: "1 Projets", folder: true }]);
  v.app.removeFile("1 Projets/b.md");
  await v.plugin.releaseArchives();
  assert.deepEqual(v.motifs(), {});
  await v.plugin.unload();
});

test("retour arrière : toutes les archives automatiques retirées, JSON d'avant retrouvé, archivage suspendu", async () => {
  const v = await vault(
    { "1 Projets/B/a.md": { stat: OLD, text: "a" }, "1 Projets/x.pdf": { stat: OLD }, "1 Projets/P/y.pdf": { stat: RECENT } },
    { fichiers: { "1 Projets/B/a.md": { "état": null } }, dossiers: { "1 Projets/P": { "état": "Archivé" } } }
  );
  const before = v.json();
  await v.check();
  assert.equal(Object.keys(v.motifs()).length, 4, "deux fichiers, le dossier B et 1 Projets");
  assert.equal(await v.plugin.clearArchives(), 4);
  assert.deepEqual(v.json().fichiers, before.fichiers);
  assert.deepEqual(v.json().dossiers, before.dossiers);
  assert.equal(v.plugin.archivageAuto, false);
  v.plugin.dailyArchives();
  assert.deepEqual(v.motifs(), {});
  await v.plugin.unload();
});

test("vérification refusée quand le JSON est vide ou les liens pas encore lus", async () => {
  const v = await vault({ "1 Projets/a.md": { stat: OLD, text: "a" } });
  const links = v.app.metadataCache.resolvedLinks;
  v.app.metadataCache.resolvedLinks = {};
  assert.equal(await v.check(), null);
  v.app.metadataCache.resolvedLinks = links;
  v.plugin.meta = { entries: {}, folders: {}, archives: {}, notesInJson: false, excluded: [] };
  assert.equal(await v.check(), null);
  assert.equal(v.json().archives, undefined);
  await v.plugin.unload();
});

test("explorateur : archives masquées à l'ouverture, bouton, puis tout remis en place au déchargement", async () => {
  const v = await vault({ "1 Projets/a.pdf": { stat: OLD }, "1 Projets/b.pdf": { stat: RECENT } });
  const classes = () => {
    const set = new Set();
    return { set, toggle: (c, on) => (on ? set.add(c) : set.delete(c)) };
  };
  const items = ["1 Projets/a.pdf", "1 Projets/b.pdf"].map((path) => ({ file: { path }, selfEl: { classList: classes() } }));
  const button = { attrs: {}, setAttribute: (k, x) => (button.attrs[k] = x), classList: classes(), remove: () => (button.removed = true) };
  class Explorer {
    getSortedFolderItems() {
      return items.slice();
    }
    revealInFolder(f) {
      this.revealed = f.path;
    }
    sort() {
      this.shown = this.getSortedFolderItems({}).map((i) => i.file.path);
    }
    requestSort() {
      this.sort();
    }
  }
  const view = new Explorer();
  view.headerDom = { addNavButton: (icon, title, cb) => ((button.click = cb), button) };
  v.app.workspace.getLeavesOfType = (t) => (t === "file-explorer" ? [{ view }] : []);
  v.plugin.setupExplorers();
  let events = 0;
  v.app.workspace.on("index-coffre:archives", () => events++);
  await v.check();
  assert.deepEqual(view.shown, ["1 Projets/b.pdf"]);
  assert.equal(events, 1);
  assert.equal(button.attrs["aria-label"], "Afficher les archives");
  button.click();
  assert.deepEqual(view.shown, ["1 Projets/a.pdf", "1 Projets/b.pdf"]);
  assert.ok(items[0].selfEl.classList.set.has("index-coffre-archive"));
  assert.equal(button.attrs["aria-label"], "Masquer les archives");
  assert.ok(v.plugin.api.archives.affichees);
  button.click();
  view.revealInFolder({ path: "1 Projets/a.pdf" });
  assert.ok(v.plugin.archivesShown, "révéler une archive masquée l'affiche");
  assert.equal(view.revealed, "1 Projets/a.pdf");
  v.plugin.showArchives(false);
  await v.plugin.unload();
  assert.equal(view.shown.length, 2);
  assert.ok(!Object.keys(view).includes("getSortedFolderItems"));
  assert.ok(button.removed);
});

test("texte comparé : sans en-tête, sans bloc vide, espaces réunis", () => {
  assert.equal(I.archiveText("---\na: 1\n---\n Un \n\n deux "), "Un deux");
  assert.equal(I.archiveText("```sommaire\n```\n"), "");
  assert.equal(I.archiveText("---\n---\n"), "");
  assert.equal(I.archiveText("```js\nx\n```"), "```js x ```");
});
