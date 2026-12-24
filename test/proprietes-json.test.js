"use strict";
// Propriétés des notes gardées dans « Métadonnées des fichiers.json » (0.17.0).

const test = require("node:test");
const assert = require("node:assert/strict");
const { internals: I, createApp, loadPlugin } = require("./helpers/env");

const META = `3 Ressources/${I.META_NAME}`;
const HEADERS = `3 Ressources/${I.HEADERS_NAME}`;
const NOW = new Date(2026, 11, 22, 10, 0, 0);

async function vault() {
  const app = createApp();
  app.workspace.getActiveFile = () => null;
  for (const d of ["00 Boîte de réception", "1 Projets", "2 Domaines/Personne", "3 Ressources/Modèles"]) app.addFolder(d);
  app.headerNote("2 Domaines/Personne/Camille.md", { type: "personne", resume: null }, "");
  app.headerNote("1 Projets/A.md", { statut: "en cours", personnes: ["[[2 Domaines/Personne/Camille|Camille]]"], tags: ["client"] }, "Texte de A\n");
  app.headerNote("3 Ressources/Modèles/Ressource.md", { resume: null }, "Modèle\n");
  app.addNote("1 Projets/Sans.md", { text: "Sans propriété\n" });
  app.addNote("1 Projets/Casse.md", { text: "---\na: b: c\n---\nTexte\n" });
  app.addFile("1 Projets/photo.png", "PNG");
  app.addFile(META, JSON.stringify({ description: "x", fichiers: { "1 Projets/photo.png": { personnes: ["[[2 Domaines/Personne/Camille|Camille]]"] } }, dossiers: { "1 Projets": { "état": "Actif" } } }));
  const plugin = await loadPlugin(app);
  const read = (p) => app.vault.contents.get(p);
  return { app, plugin, read, json: () => JSON.parse(read(META)), md: () => app.vault.getMarkdownFiles(), at: (p) => app.vault.getAbstractFileByPath(p) };
}
const indexOf = async (app) => I.buildJson(await I.buildIndexData(app, { now: NOW }), NOW);
const facts = (idx) => idx.notes.map((n) => [n.chemin, n.proprietes, n.tags, n.liens_sortants, n.retroliens, n.resume]);

test("migration : mêmes propriétés, tags, liens et rétroliens, puis retour au caractère près", async () => {
  const v = await vault();
  const before = new Map(v.md().map((f) => [f.path, v.read(f.path)]));
  const idx = facts(await indexOf(v.app));

  const r = await v.plugin.moveHeaders(v.md(), { activer: true });
  assert.deepEqual(r.deplacees.sort(), ["1 Projets/A.md", "2 Domaines/Personne/Camille.md"]);
  assert.equal(r.proprietes, 5);
  assert.equal(r.remplies, 4);
  assert.equal(r.sansEnTete, 1);
  assert.deepEqual(r.exclues, ["3 Ressources/Modèles/Ressource.md"]);
  assert.deepEqual(r.erreurs.map((e) => e.chemin), ["1 Projets/Casse.md"]);
  assert.equal(v.read("1 Projets/A.md"), "Texte de A\n");
  assert.equal(v.read("2 Domaines/Personne/Camille.md"), "\n", "jamais un fichier vide");
  assert.equal(v.read("1 Projets/Casse.md"), before.get("1 Projets/Casse.md"), "en-tête illisible laissé tel quel");
  assert.equal(v.json().proprietes_des_notes, "json");
  assert.equal(v.json().dossiers["1 Projets"]["état"], "Actif");
  assert.deepEqual(Object.keys(v.json().fichiers), Object.keys(v.json().fichiers).slice().sort());
  assert.ok(v.read(HEADERS).includes("en cours"));
  assert.deepEqual(facts(await indexOf(v.app)), idx);

  const back = await v.plugin.restoreHeaders();
  assert.equal(back.identiques, 2);
  assert.deepEqual(back.erreurs, []);
  for (const [p, text] of before) assert.equal(v.read(p), text, p);
  assert.deepEqual(Object.keys(v.json().fichiers), ["1 Projets/photo.png"]);
  assert.equal(v.json().proprietes_des_notes, undefined);
  assert.deepEqual(facts(await indexOf(v.app)), idx);
  await v.plugin.unload();
});

test("après migration : modifier une note n'écrit que dans le JSON, le retour garde la modification", async () => {
  const v = await vault();
  await v.plugin.moveHeaders(v.md(), { activer: true });
  await v.plugin.setMetaProp(v.at("1 Projets/A.md"), "statut", "terminé");
  assert.equal(v.json().fichiers["1 Projets/A.md"].statut, "terminé");
  assert.equal(v.read("1 Projets/A.md"), "Texte de A\n");
  const back = await v.plugin.restoreHeaders();
  assert.deepEqual(back.reecrites, ["1 Projets/A.md"]);
  assert.match(v.read("1 Projets/A.md"), /^---\n\{"statut":"terminé".*\n---\nTexte de A\n$/);
  await v.plugin.unload();
});

test("en-tête ajouté par un autre outil : réuni à la lecture, déplacé à la première modification", async () => {
  const v = await vault();
  await v.plugin.moveHeaders(v.md(), { activer: true });
  const f = v.app.headerNote("1 Projets/Externe.md", { statut: "neuf", liens: ["b"] }, "Texte\n");
  assert.equal(v.plugin.api.lire(f).statut, "neuf");
  await v.plugin.setMetaProp(f, "resume", "court");
  assert.equal(v.read("1 Projets/Externe.md"), "Texte\n");
  assert.deepEqual(v.json().fichiers["1 Projets/Externe.md"], { statut: "neuf", liens: ["b"], resume: "court" });
  assert.deepEqual(I.mergeProps({ a: "1", l: ["x"], n: "gardé" }, { a: "2", l: ["y", "x"], n: null }), { a: "2", l: ["x", "y"], n: "gardé" });
  await v.plugin.unload();
});

test("JSON vide ou illisible pendant une synchronisation : écriture refusée", async () => {
  const v = await vault();
  await v.plugin.moveHeaders(v.md(), { activer: true });
  const good = v.read(META);
  for (const bad of ["", good.slice(0, 60)]) {
    v.app.vault.contents.set(META, bad);
    await v.plugin.refreshMeta();
    await assert.rejects(v.plugin.setMetaProp(v.at("1 Projets/A.md"), "statut", "x"));
    assert.equal(v.read(META), bad);
    assert.equal(v.plugin.jsonProps("1 Projets/A.md").statut, "en cours");
  }
  await v.plugin.unload();
});

test("modifications simultanées réunies en une seule écriture", async () => {
  const v = await vault();
  await v.plugin.moveHeaders(v.md(), { activer: true });
  const n = v.app.vault.writes.length;
  await Promise.all(["a", "b", "c"].map((k) => v.plugin.setMetaProp(v.at("1 Projets/A.md"), k, k)));
  assert.equal(v.app.vault.writes.length, n + 1);
  assert.equal(v.json().fichiers["1 Projets/A.md"].c, "c");
  await v.plugin.unload();
});

test("renommage : fiche déplacée et liens des propriétés corrigés", async () => {
  const v = await vault();
  await v.plugin.moveHeaders(v.md(), { activer: true });
  await v.plugin.renameMeta([{ oldPath: "2 Domaines/Personne/Camille.md", newPath: "2 Domaines/Personne/Camille M.md", folder: false }]);
  const d = v.json();
  assert.equal(d.fichiers["2 Domaines/Personne/Camille M.md"].type, "personne");
  assert.deepEqual(d.fichiers["1 Projets/A.md"].personnes, ["[[2 Domaines/Personne/Camille M|Camille M]]"]);
  assert.deepEqual(d.fichiers["1 Projets/photo.png"].personnes, ["[[2 Domaines/Personne/Camille M|Camille M]]"]);
  assert.ok(JSON.parse(v.read(HEADERS)).entetes["2 Domaines/Personne/Camille M.md"]);
  const stale = () => true;
  assert.equal(I.renameInValue("voir [[Camille]] et [[1 Projets/A#x|A]]", "2 D/Camille.md", "2 D/Sol.md", false, stale), "voir [[2 D/Sol|Sol]] et [[1 Projets/A#x|A]]");
  assert.equal(I.renameInValue("[[1 Projets/A/b|b]] [[1 Projets/AB/c]]", "1 Projets/A", "4 Z/A", true, stale), "[[4 Z/A/b|b]] [[1 Projets/AB/c]]");
  await v.plugin.unload();
});

test("nouvelle note : en-tête dans le texte avant la migration, fiche dans le JSON après", async () => {
  const v = await vault();
  assert.match(await v.plugin.nouvelleNote("1 Projets/N.md"), /^---\nresume:\ncréé: "\d{4}-\d{2}-\d{2}"\nformat: \[\]\n[\s\S]*personnes: \[\]\n---\n$/);
  await v.plugin.moveHeaders(v.md(), { activer: true });
  assert.equal(await v.plugin.nouvelleNote("1 Projets/N.md"), "");
  assert.deepEqual(v.json().fichiers["1 Projets/N.md"].sujet, []);
  assert.match(await v.plugin.nouvelleNote("3 Ressources/Modèles/Autre.md"), /^---/, "les modèles gardent leur en-tête");
  await v.plugin.unload();
});
