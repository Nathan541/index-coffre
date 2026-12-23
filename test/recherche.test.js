"use strict";
// Recherche par propriété : même résultat que les propriétés viennent de l'en-tête ou du JSON.

const test = require("node:test");
const assert = require("node:assert/strict");
const { internals: I } = require("./helpers/env");

const index = {
  notes: [
    { chemin: "A.md", dossier: "", proprietes: { format: ["[[2 Domaines/Format/Figma site|Figma site]]"], "méthode": "Agile", resume: null } },
    { chemin: "1 Projets/B.md", dossier: "1 Projets", proprietes: { Format: "figma site", "méthode": ["[[2 Domaines/Méthode/Agile]]", "Kanban"] } },
    { chemin: "C.md", dossier: "", proprietes: { "méthode": [], priorité: 2 } },
    { chemin: "D.md", dossier: "" }
  ],
  autres_fichiers: [{ chemin: "plan.pdf", dossier: "", proprietes: { format: ["Livre"] } }, { chemin: "x.png", dossier: "" }]
};
const paths = (prop, text) => I.searchMatches(I.searchEntries(index), prop, text).map((m) => m.entry.chemin);

test("propriétés remplies seulement, domaines d'abord", () => {
  assert.deepEqual(I.searchProps(I.searchEntries(index)).map((p) => [p.prop, p.count]), [["format", 3], ["méthode", 2], ["priorité", 1]]);
});
test("valeurs : lien, texte et casse réunis, les plus utilisées d'abord", () => {
  assert.deepEqual(I.searchValueList(I.searchEntries(index), "format"), [{ label: "Figma site", count: 2 }, { label: "Livre", count: 1 }]);
  assert.deepEqual(I.searchValueList(I.searchEntries(index), "méthode"), [{ label: "Agile", count: 2 }, { label: "Kanban", count: 1 }]);
});
test("correspondances : exacte sinon partielle, sans accents ni majuscules", () => {
  assert.deepEqual(paths("format", "Figma site"), ["A.md", "1 Projets/B.md"]);
  assert.deepEqual(paths("format", "FIGMA"), ["A.md", "1 Projets/B.md"]);
  assert.deepEqual(paths("format", "livre"), ["plan.pdf"]);
  assert.deepEqual(paths("priorité", "2"), ["C.md"]);
  assert.deepEqual(paths("méthode", "Figma"), []);
  assert.deepEqual(paths("format", " "), []);
});
