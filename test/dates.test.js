"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { internals: I, createApp } = require("./helpers/env");

const NOW = new Date(2026, 10, 30, 11, 0, 0);
const at = (y, m, d, h, mi) => new Date(y, m - 1, d, h, mi).getTime();

test("dates de création et de modification dans le JSON et dans les lignes", async () => {
  const app = createApp();
  app.addNote("A.md", { stat: { ctime: at(2026, 1, 5, 9, 3), mtime: at(2026, 11, 29, 18, 40), size: 1 } });
  app.addNote("B.md", { stat: { ctime: at(2025, 6, 1, 8, 0), mtime: at(2026, 11, 30, 10, 15), size: 1 } });
  app.addFile("img.png", "PNG", { ctime: at(2026, 3, 2, 12, 0), mtime: at(2026, 3, 2, 12, 0), size: 3 });
  app.addFile("Sans date.pdf", "x", { ctime: 0, mtime: 0, size: 1 });
  const json = I.buildJson(await I.buildIndexData(app, { now: NOW }), NOW);
  const a = json.notes.find((n) => n.chemin === "A.md");
  assert.equal(a.cree, "2026-01-05 09:03");
  assert.equal(a.modifie, "2026-11-29 18:40");
  const img = json.autres_fichiers.find((f) => f.chemin === "img.png");
  assert.equal(img.cree, "2026-03-02 12:00");
  assert.equal(json.autres_fichiers.find((f) => f.chemin === "Sans date.pdf").cree, "");
  const rows = I.buildRows(json);
  assert.equal(rows.find((r) => r.chemin === "B.md").modifie, "2026-11-30 10:15");
});

test("sortValue : texte triable, vide = null (toujours en fin de liste)", () => {
  assert.equal(I.sortValue({ modifie: "2026-11-30 10:15" }, "modifie"), "2026-11-30 10:15");
  assert.equal(I.sortValue({ cree: "" }, "cree"), null);
});

test("dateLabel : format lisible en français", () => {
  assert.equal(I.dateLabel("2026-11-30 10:05"), "30 nov. 2026");
  assert.equal(I.dateLabel("2026-01-05 09:03", true), "5 janv. 2026 à 09 h 03");
  assert.equal(I.dateLabel(""), "");
});
