"use strict";
// Propriétés des dossiers (« note d'état ») et de tous les types de fichiers (0.16.0).

const test = require("node:test");
const assert = require("node:assert/strict");
const { internals: I, createApp, loadPlugin } = require("./helpers/env");

const NOW = new Date(2026, 11, 21, 16, 0, 0);
const META = "3 Ressources/Métadonnées des fichiers.json";

function vault(meta) {
  const app = createApp();
  app.addFolder("1 Projets/Projet A");
  app.addFolder("1 Projets/Projet B");
  app.addFolder("3 Ressources");
  app.addNote("1 Projets/Projet A/Projet A.md", { fm: { resume: "Refonte" } });
  app.addNote("1 Projets/Projet B/Cahier des charges.md");
  app.addNote("2 Domaines/Personne/Camille.md");
  app.addFile("1 Projets/Projet A/maquette.png", "PNG");
  app.addFile("Bases/Projets.canvas", "{}");
  app.addFile(META, JSON.stringify(meta));
  return app;
}

const SAMPLE = {
  fichiers: {
    "1 Projets/Projet A/maquette.png": { personnes: ["[[2 Domaines/Personne/Camille|Camille]]"] },
    "Bases/Projets.canvas": { resume: "Plan des projets" },
    // Dossier rangé par erreur dans « fichiers » : reconnu comme dossier.
    "1 Projets/Projet B": { "état": "En cours" }
  },
  dossiers: {
    "1 Projets/Projet A": { "état": "Archivé", personnes: ["[[2 Domaines/Personne/Camille|Camille]]"] },
    "1 Projets/Disparu": { "état": "Archivé" }
  }
};

test("dossiers : propriétés, liens et rétroliens dans l'index", async () => {
  const app = vault(SAMPLE);
  const data = await I.buildIndexData(app, { now: NOW });
  const json = I.buildJson(data, NOW);
  // Tous les dossiers du coffre y sont, décrits ou non. Un dossier disparu n'y est plus.
  assert.deepEqual(json.dossiers.map((d) => d.chemin), ["1 Projets", "1 Projets/Projet A", "1 Projets/Projet B", "3 Ressources"]);
  assert.deepEqual(json.dossiers[0].proprietes, {});
  const k = json.dossiers[1];
  assert.equal(k.nom, "Projet A");
  assert.equal(k.dossier, "1 Projets");
  assert.equal(k.proprietes["état"], "Archivé");
  assert.deepEqual(k.liens_sortants, ["2 Domaines/Personne/Camille.md"]);
  assert.equal(json.dossiers[2].proprietes["état"], "En cours");
  assert.equal(json.totaux.dossiers, 4);
  assert.equal(json.totaux.dossiers_decrits, 2);
  assert.equal(json.metadonnees_fichiers.dossiers_decrits, 3);
  assert.equal(json.metadonnees_fichiers.fichiers_decrits, 2);
  // Le dossier et l'image pointent tous deux vers Camille.
  const camille = json.notes.find((n) => n.chemin === "2 Domaines/Personne/Camille.md");
  assert.deepEqual(camille.retroliens, ["1 Projets/Projet A", "1 Projets/Projet A/maquette.png"]);
  // Les fichiers de tout type (ici un canvas) gardent leurs propriétés.
  const canvas = json.autres_fichiers.find((f) => f.chemin === "Bases/Projets.canvas");
  assert.equal(canvas.proprietes.resume, "Plan des projets");
});

test("dossiers : lignes du tableau avec l'état en statut", async () => {
  const app = vault(SAMPLE);
  const json = I.buildJson(await I.buildIndexData(app, { now: NOW }), NOW);
  const rows = I.buildRows(json);
  const row = rows.find((r) => r.chemin === "1 Projets/Projet A");
  assert.equal(row.type, "Dossier");
  assert.equal(rows.filter((r) => r.estDossier).length, 2, "une ligne par dossier décrit");
  assert.equal(row.statut, "Archivé");
  assert.equal(row.estDossier, true);
  assert.equal(row["p:personnes"], "Camille");
});

test("dossiers : écrire, déplacer et renommer la note d'état", async () => {
  const app = vault(SAMPLE);
  const plugin = await loadPlugin(app);
  const read = () => JSON.parse(app.vault.contents.get(META));
  const kino = app.vault.getAbstractFileByPath("1 Projets/Projet A");
  const projetB = app.vault.getAbstractFileByPath("1 Projets/Projet B");

  await plugin.setMetaProp(kino, "resume", "Ancien client");
  assert.deepEqual(read().dossiers["1 Projets/Projet A"], { "état": "Archivé", personnes: ["[[2 Domaines/Personne/Camille|Camille]]"], resume: "Ancien client" });

  // L'entrée rangée dans « fichiers » passe dans « dossiers » à la première modification.
  await plugin.setMetaProp(projetB, "état", "Archivé");
  assert.equal(read().fichiers["1 Projets/Projet B"], undefined);
  assert.equal(read().dossiers["1 Projets/Projet B"]["état"], "Archivé");

  // Les propriétés d'un fichier restent dans « fichiers ».
  const png = app.vault.getAbstractFileByPath("1 Projets/Projet A/maquette.png");
  await plugin.setMetaProp(png, "resume", "Accueil");
  assert.equal(read().fichiers["1 Projets/Projet A/maquette.png"].resume, "Accueil");

  // Dossier renommé : sa note d'état et les fichiers décrits qu'il contient suivent.
  await plugin.moveFolderMeta("1 Projets/Projet A", "1 Projets/Projet A 2024");
  const after = read();
  assert.equal(after.dossiers["1 Projets/Projet A"], undefined);
  assert.equal(after.dossiers["1 Projets/Projet A 2024"]["état"], "Archivé");
  assert.equal(after.fichiers["1 Projets/Projet A 2024/maquette.png"].resume, "Accueil");
  assert.equal(after.fichiers["1 Projets/Projet A/maquette.png"], undefined);
  // Un dossier au nom proche n'est pas touché.
  assert.ok(after.dossiers["1 Projets/Projet B"]);

  await plugin.unload();
});

test("dossiers : fichier de métadonnées créé dans 3 Ressources avec la section dossiers", async () => {
  const app = createApp();
  app.addFolder("3 Ressources");
  app.addFolder("1 Projets/Projet C");
  app.addNote("1 Projets/Projet C/Projet C.md");
  const plugin = await loadPlugin(app);
  await plugin.setMetaProp(app.vault.getAbstractFileByPath("1 Projets/Projet C"), "état", "Archivé");
  const data = JSON.parse(app.vault.contents.get(META));
  assert.deepEqual(data.fichiers, {});
  assert.deepEqual(data.dossiers, {
    "1 Projets/Projet C": { "état": "Archivé", resume: null, "créé": null, format: [], sujet: [], "méthode": [], "aréa": [], casquette: [], personnes: [] }
  }, "mêmes propriétés qu'un fichier");
  await plugin.unload();
});
