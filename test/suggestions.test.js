"use strict";
// Valeurs proposées dans le panneau, clic sur un dossier et numéros des dossiers racine (0.20.0).

const test = require("node:test");
const assert = require("node:assert/strict");
const { internals: I, createApp, loadPlugin } = require("./helpers/env");

const META = `03 Ressources/${I.META_NAME}`;
const labels = (list) => list.map((o) => o.label);

async function vault(meta) {
  const app = createApp();
  for (const d of ["00 Inbox", "01 Projets/Projet A", "02 Domaines/Format", "03 Ressources/Modèles"]) app.addFolder(d);
  app.addNote("01 Projets/Projet A/Note.md");
  app.addNote("02 Domaines/Format/Article.md");
  app.addNote("02 Domaines/Format/Étude.md");
  app.addFile(META, JSON.stringify(Object.assign({ proprietes_des_notes: "json", notes_exclues: ["3 Ressources/Modèles"], fichiers: {}, dossiers: {} }, meta)));
  const plugin = await loadPlugin(app);
  await plugin.refreshMeta();
  return { app, plugin, json: () => JSON.parse(app.vault.contents.get(META)), at: (p) => app.vault.getAbstractFileByPath(p) };
}

test("valeurs proposées : début du nom, puis début d'un mot, puis reste, sans accents", () => {
  const options = [
    { label: "Carte", count: 9 },
    { label: "Livre d'art", count: 1 },
    { label: "Article", count: 1 },
    { label: "Artisan", count: 4 },
    { label: "Étude", count: 0 }
  ];
  assert.deepEqual(labels(I.matchValues(options, "art")), ["Artisan", "Article", "Livre d'art", "Carte"]);
  assert.deepEqual(labels(I.matchValues(options, "etu")), ["Étude"]);
  assert.deepEqual(labels(I.matchValues(options, "")), ["Carte", "Artisan", "Article", "Livre d'art", "Étude"]);
  assert.deepEqual(I.matchValues(options, "zzz"), []);
});

test("valeurs connues : listes, liens et dossiers réunis, liens morts écartés", async () => {
  const v = await vault({
    fichiers: {
      "a.pdf": { format: ["[[02 Domaines/Format/Article|Article]]"], "étiquettes": ["UI", "Dev"], avancement: 0.5 },
      "b.pdf": { format: ["Article", "[[5 À trier/Perdu|Perdu]]"], "étiquettes": ["UI"], avancement: null }
    },
    dossiers: { "01 Projets/Projet A": { "état": "En cours", format: [] } }
  });
  const known = (prop) => v.plugin.knownValues(prop, v.plugin.meta);
  assert.deepEqual(known("format"), [{ label: "Article", value: "[[02 Domaines/Format/Article|Article]]", count: 2, list: true }]);
  assert.deepEqual(known("étiquettes").map((o) => [o.label, o.count]), [["UI", 2], ["Dev", 1]]);
  assert.equal(known("avancement")[0].value, 0.5);
  assert.deepEqual(labels(known("état")), ["En cours"]);
  await v.plugin.unload();
});

test("dossiers racine renumérotés : pages de domaine, modèles et JSON toujours reconnus", async () => {
  const v = await vault();
  assert.deepEqual(v.plugin.domainPages("Format").map((p) => p.basename), ["Article", "Étude"]);
  assert.equal(await v.plugin.domainLink("Format", "article"), "[[02 Domaines/Format/Article|Article]]");
  assert.equal(await v.plugin.domainLink("Format", "Livre"), "[[02 Domaines/Format/Livre|Livre]]");
  assert.ok(v.at("02 Domaines/Format/Livre.md"));
  assert.equal(v.plugin.notesInJson("03 Ressources/Modèles/Ressource.md"), false);
  assert.equal(v.plugin.notesInJson("03 Ressources/Modèles bis/Ressource.md"), true);
  assert.equal(v.plugin.metaFile().path, META);
  await v.plugin.unload();
});

test("archives : une page de domaine ou un modèle archivé à tort après un renommage redevient actif", async () => {
  const doublon = { mode: "auto", le: "2026-12-23 17:50:35", motif: "doublon", copie_de: "02 Domaines/Format/Article.md" };
  const v = await vault({
    fichiers: { "02 Domaines/Format/Étude.md": { "état": "Archivé" }, "03 Ressources/Modèles/Copie.md": { "état": "Archivé" } },
    archives: { "02 Domaines/Format/Étude.md": doublon, "03 Ressources/Modèles/Copie.md": doublon }
  });
  for (const p of ["02 Domaines/Format/Article.md", "02 Domaines/Format/Étude.md"]) v.app.vault.contents.set(p, "même texte");
  v.app.addNote("03 Ressources/Modèles/Copie.md", { text: "même texte" });
  await v.plugin.runArchives(true);
  assert.deepEqual(v.json().archives, {});
  assert.deepEqual(v.json().fichiers, {});
  await v.plugin.unload();
});

test("clic sur un dossier de l'explorateur : ses propriétés s'affichent, sauf sur la flèche ou avec une touche", async () => {
  const v = await vault();
  const shown = [];
  v.plugin.revealMetaPanel = async (focus, target) => shown.push([focus, target.path]);
  // Élément cliqué : answers dit à quels sélecteurs il répond.
  const click = (answers, extra) => {
    const title = { getAttribute: () => "01 Projets/Projet A" };
    v.plugin.onExplorerClick(Object.assign({ button: 0, target: { closest: (sel) => (answers.some((a) => sel.includes(a)) ? title : null) } }, extra));
  };
  click([".nav-folder-title"]);
  click([".nav-folder-title", ".collapse-icon"]);
  click([".nav-folder-title"], { metaKey: true });
  click([".nav-file-title"]);
  assert.deepEqual(shown, [[false, "01 Projets/Projet A"]]);
  await v.plugin.api.montrer("introuvable");
  assert.equal(shown.length, 1);
  await v.plugin.unload();
});

test("dossier affiché : page de dossier du graphe et note du même nom reconnues (0.20.1)", async () => {
  const { app, at } = await vault();
  app.addNote("01 Projets/Projet A/Projet A.md");
  const view = (state) => ({ getState: () => state });
  assert.equal(I.folderOfView(app, view({ folder: "01 Projets/Projet A" })), at("01 Projets/Projet A"));
  assert.equal(I.folderOfView(app, view({ folder: "01 Projets/Absent" })), null);
  assert.equal(I.folderOfView(app, view({})), null);
  assert.equal(I.folderOfView(app, null), null);
  assert.equal(I.isFolderNote(at("01 Projets/Projet A/Projet A.md"), at("01 Projets/Projet A")), true);
  assert.equal(I.isFolderNote(at("01 Projets/Projet A/Note.md"), at("01 Projets/Projet A")), false);
  assert.equal(I.isFolderNote(at("01 Projets/Projet A/Projet A.md"), at("01 Projets")), false);
});
