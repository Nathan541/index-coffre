"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { internals: I, createApp, loadPlugin, sleep, notices } = require("./helpers/env");

const NOW = new Date(2026, 10, 25, 15, 0, 0);

function sampleVault() {
  const app = createApp();
  app.addNote("Accueil.md", { links: ["Projet A", "Idée perdue"], tags: ["#accueil"] });
  app.addNote("1 Projets/Projet A.md", {
    fm: { statut: "en cours", client: "[[Acme]]", tags: ["projet", "client/acme"], priorité: 2, échéance: "2026-12-01" },
    links: ["Design"],
    tags: ["#urgent"]
  });
  app.addNote("1 Projets/Projet B.md", { fm: { statut: "fini", tags: ["projet"], priorité: 1, échéance: "2026-10-01" } });
  app.addNote("2 Domaines/Acme.md", { fm: { type: "client" } });
  app.addNote("2 Domaines/Design.md", { links: ["Projet A"], embeds: ["schema.png"] });
  app.addFile("2 Domaines/schema.png", "PNG");
  app.addBase("Bases/Projets.base", "y1", {
    filters: { and: ["file.inFolder(\"1 Projets\")", "file.hasTag(\"projet\")"] },
    views: [
      { type: "table", name: "En cours", filters: "statut != \"fini\"" },
      { type: "table", name: "Tous" }
    ]
  });
  return app;
}

function evalOn(app, path, expr, formulas) {
  const env = I.createEnv(app, { now: NOW });
  const ev = new I.Evaluator(env, env.fileAt(path), formulas);
  return ev.eval(env.parse(expr));
}

// Texte de l'index sans le code : ce qu'Obsidian analyse vraiment.
function outsideCode(md) {
  return md.replace(/(`+)[\s\S]*?\1/g, "");
}

test("analyse des expressions", () => {
  assert.deepEqual(I.parseExpression("1 + 2 * 3"), { t: "bin", op: "+", l: { t: "lit", v: 1 }, r: { t: "bin", op: "*", l: { t: "lit", v: 2 }, r: { t: "lit", v: 3 } } });
  assert.equal(I.parseExpression('file.hasTag("a", "b")').t, "call");
  assert.equal(I.parseExpression('note["ma propriété"] == \'x\'').t, "bin");
  assert.equal(I.parseExpression("!(a && b) || c").op, "||");
  assert.throws(() => I.parseExpression("a ==="), I.UnsupportedError);
  assert.throws(() => I.parseExpression('"non fermé'), I.UnsupportedError);
  assert.throws(() => I.parseExpression("/regex/.matches(x)"), I.UnsupportedError);
});

test("évaluation : propriétés, fichiers, tags, liens", () => {
  const app = sampleVault();
  const A = "1 Projets/Projet A.md";
  assert.equal(evalOn(app, A, 'statut == "en cours"'), true);
  assert.equal(evalOn(app, A, 'note.statut == "en cours"'), true);
  assert.equal(evalOn(app, A, 'note["statut"] != "fini"'), true);
  assert.equal(evalOn(app, A, "priorité > 1 && priorité <= 2"), true);
  assert.equal(evalOn(app, A, "absente == null"), true);
  assert.equal(evalOn(app, A, "absente > 3"), false);
  assert.equal(evalOn(app, A, 'file.hasTag("projet")'), true);
  assert.equal(evalOn(app, A, 'file.hasTag("client")'), true, "tag imbriqué client/acme");
  assert.equal(evalOn(app, A, 'file.hasTag("#urgent")'), true, "tag du texte");
  assert.equal(evalOn(app, A, 'file.hasTag("autre", "projet")'), true);
  assert.equal(evalOn(app, A, 'file.hasTag("proj")'), false);
  assert.equal(evalOn(app, A, 'file.inFolder("1 Projets")'), true);
  assert.equal(evalOn(app, A, 'file.inFolder("1 Proj")'), false);
  assert.equal(evalOn(app, A, 'file.hasLink("Design")'), true);
  assert.equal(evalOn(app, A, 'file.hasLink("2 Domaines/Acme.md")'), true, "lien du frontmatter");
  assert.equal(evalOn(app, A, 'file.hasLink("Accueil")'), false);
  assert.equal(evalOn(app, A, 'client == link("Acme")'), true);
  assert.equal(evalOn(app, A, 'client == "[[Acme]]"'), true);
  assert.equal(evalOn(app, A, 'file.hasProperty("client")'), true);
  assert.equal(evalOn(app, A, 'file.ext == "md" && file.name == "Projet A.md" && file.basename == "Projet A"'), true);
  assert.equal(evalOn(app, A, 'file.folder == "1 Projets"'), true);
  assert.equal(evalOn(app, A, 'tags.contains("projet")'), true);
  assert.equal(evalOn(app, A, 'statut.contains("cours") && statut.startsWith("en")'), true);
  assert.equal(evalOn(app, A, 'statut.lower().endsWith("cours")'), true);
  assert.equal(evalOn(app, A, "file.tags.length"), 3);
  assert.equal(evalOn(app, A, 'file.links.contains(link("Design"))'), true);
  assert.equal(evalOn(app, "2 Domaines/Design.md", 'file.backlinks.contains(file("Projet A"))'), true);
  assert.equal(evalOn(app, "2 Domaines/Design.md", 'file.embeds.contains(link("schema.png"))'), true);
  assert.equal(evalOn(app, A, 'link("Design").linksTo(file("Projet A"))'), true);
  assert.equal(evalOn(app, A, 'if(priorité > 1, "haute", "basse")'), "haute");
});

test("évaluation : dates, durées et formules", () => {
  const app = sampleVault();
  const A = "1 Projets/Projet A.md";
  const B = "1 Projets/Projet B.md";
  assert.equal(evalOn(app, A, "échéance > today()"), true);
  assert.equal(evalOn(app, B, "échéance > today()"), false);
  assert.equal(evalOn(app, A, 'date(échéance) < today() + "1 week"'), true);
  assert.equal(evalOn(app, A, 'date(échéance) < today() + "3 days"'), false);
  assert.equal(evalOn(app, A, 'date("2026-12-01").year == 2026'), true);
  assert.equal(evalOn(app, A, 'file.mtime < now() - "1d"'), true);
  assert.equal(evalOn(app, A, "formula.double > 3", { double: "priorité * 2" }), true);
  assert.throws(() => evalOn(app, A, "formula.x", { x: "formula.x" }), I.UnsupportedError);
  assert.throws(() => evalOn(app, A, "file.inconnu"), I.UnsupportedError);
  assert.throws(() => evalOn(app, A, "regex(statut)"), I.UnsupportedError);
  assert.throws(() => evalOn(app, A, "statut.magie()"), I.UnsupportedError);
  assert.throws(() => evalOn(app, A, "this.file.name"), I.UnsupportedError);
  // Propriété absente : erreur pour cette note seulement, la note ne correspond pas.
  assert.throws(() => evalOn(app, A, 'absente.contains("x")'), I.EvalError);
});

test("Bases : filtres globaux et de vue combinés, et/ou/non", () => {
  const app = sampleVault();
  const env = I.createEnv(app, { now: NOW });
  const r = I.evaluateBase({ filters: { and: ['file.inFolder("1 Projets")', 'file.hasTag("projet")'] }, views: [{ type: "table", name: "En cours", filters: 'statut != "fini"' }, { type: "cards", name: "Tous" }] }, env);
  assert.equal(r.unsupported, null);
  assert.equal(r.filters, '(file.inFolder("1 Projets")) && (file.hasTag("projet"))');
  assert.deepEqual(r.views[0].matches, ["1 Projets/Projet A.md"]);
  assert.deepEqual(r.views[1].matches, ["1 Projets/Projet A.md", "1 Projets/Projet B.md"]);
  assert.equal(r.views[1].type, "cards");

  const or = I.evaluateBase({ filters: { or: ['type == "client"', 'file.ext == "png"'] } }, env);
  assert.deepEqual(or.views[0].matches, ["2 Domaines/Acme.md", "2 Domaines/schema.png"]);
  const not = I.evaluateBase({ filters: { not: ['file.ext == "md"', 'file.ext == "base"'] } }, env);
  assert.deepEqual(not.views[0].matches, ["2 Domaines/schema.png"]);
  // Sans filtre : tous les fichiers sauf l'index.
  const all = I.evaluateBase({}, env);
  assert.equal(all.views[0].matches.length, env.files.length);
  // Fonction inconnue : Base signalée, pas de liste fausse.
  const bad = I.evaluateBase({ filters: "file.name.matches(/x/)" }, env);
  assert.ok(bad.unsupported);
  const bad2 = I.evaluateBase({ views: [{ type: "table", name: "V", filters: "this.file.name == file.name" }] }, env);
  assert.equal(bad2.unsupported, null);
  assert.match(bad2.views[0].unsupported, /this/);
  assert.deepEqual(bad2.views[0].matches, []);
});

test("index : contenu de chaque note et des Bases", async () => {
  const app = sampleVault();
  const data = await I.buildIndexData(app, { now: NOW });
  const A = data.notes.find((n) => n.path === "1 Projets/Projet A.md");
  assert.equal(A.title, "Projet A");
  assert.deepEqual(A.properties.statut, "en cours");
  assert.deepEqual(A.tags, ["#client/acme", "#projet", "#urgent"]);
  assert.deepEqual(A.links, ["2 Domaines/Acme.md", "2 Domaines/Design.md"]);
  assert.deepEqual(A.backlinks, ["2 Domaines/Design.md", "Accueil.md"]);
  const accueil = data.notes.find((n) => n.path === "Accueil.md");
  assert.deepEqual(accueil.missingLinks, ["Idée perdue"]);
  assert.deepEqual(data.notes.map((n) => n.path), ["1 Projets/Projet A.md", "1 Projets/Projet B.md", "2 Domaines/Acme.md", "2 Domaines/Design.md", "Accueil.md"]);
  assert.equal(data.bases.length, 1);
  assert.equal(data.bases[0].name, "Projets");
  assert.deepEqual(data.bases[0].views[0].matches, ["1 Projets/Projet A.md"]);

  const md = I.renderIndex(data, NOW);
  assert.match(md, /^# Index du coffre\n/);
  assert.match(md, /Mis à jour : 2026-11-25 15:00/);
  assert.match(md, /Contenu : 5 notes, 1 bases\./);
  assert.match(md, /### `1 Projets\/Projet A\.md`\n- Titre : `Projet A`\n- Propriétés : `statut: "en cours"`, `client: "\[\[Acme\]\]"`/);
  assert.match(md, /- Tags : `#client\/acme`, `#projet`, `#urgent`/);
  assert.match(md, /- Liens sortants : `2 Domaines\/Acme\.md`, `2 Domaines\/Design\.md`/);
  assert.match(md, /- Rétroliens : `2 Domaines\/Design\.md`, `Accueil\.md`/);
  assert.match(md, /- Liens absents : `Idée perdue`/);
  assert.match(md, /### `Bases\/Projets\.base`\n- Nom : `Projets`\n- Filtres de la base : `\(file\.inFolder\("1 Projets"\)\) && \(file\.hasTag\("projet"\)\)`/);
  assert.match(md, /- Vue `En cours` \(table\), filtres `statut != "fini"` : 1 fichiers : `1 Projets\/Projet A\.md`/);
  assert.match(md, /- Vue `Tous` \(table\), sans filtre propre : 2 fichiers/);
  // Ni lien ni tag visibles par Obsidian hors du code.
  const plain = outsideCode(md);
  assert.ok(!plain.includes("[["), "aucun lien [[ ]] hors code");
  assert.ok(!/(^|\s)#[^\s#]/.test(plain.replace(/^#+ .*$/gm, "")), "aucun tag hors code");
});

test("index : valeurs avec accents graves, Base illisible, Base non prise en charge", async () => {
  const app = createApp();
  app.addNote("Code.md", { fm: { extrait: "a `b` c", fin: "x`" } });
  app.addBase("Cassée.base", "pas du yaml enregistré pour le test", undefined);
  app.vault.contents.set("Cassée.base", "::: invalide");
  app.addBase("Avancée.base", "y-adv", { filters: 'file.name.matches(/x/)' });
  const data = await I.buildIndexData(app, { now: NOW });
  const md = I.renderIndex(data, NOW);
  assert.ok(md.includes('``extrait: "a `b` c"``'));
  assert.ok(md.includes('``fin: "x`"``'));
  assert.match(md, /### `Cassée\.base`\n- Nom : `Cassée`\n- Base illisible : `YAML invalide`/);
  assert.match(md, /### `Avancée\.base`[\s\S]*non calculées, filtre non pris en charge/);
});

test("I.code : contenu toujours protégé", () => {
  assert.equal(I.code("abc"), "`abc`");
  assert.equal(I.code("a`b"), "``a`b``");
  assert.equal(I.code("`x"), "`` `x ``");
  assert.equal(I.code("ligne1\nligne2"), "`ligne1 ligne2`");
});

test("l'index est exclu de l'indexation", async () => {
  const app = sampleVault();
  app.addNote("Index du coffre.md", { links: ["Projet A"], tags: ["#index"] });
  const data = await I.buildIndexData(app, { now: NOW });
  assert.ok(!data.notes.some((n) => n.path === "Index du coffre.md"));
  const A = data.notes.find((n) => n.path === "1 Projets/Projet A.md");
  assert.ok(!A.backlinks.includes("Index du coffre.md"));
  const env = I.createEnv(app, { now: NOW });
  assert.ok(!env.files.some((f) => f.path === "Index du coffre.md"));
});

test("module : création automatique puis mise à jour après un changement", async () => {
  const app = sampleVault();
  const plugin = await loadPlugin(app);
  try {
    app.workspace.triggerLayoutReady();
    await sleep(80);
    const index = app.vault.getAbstractFileByPath("Index du coffre.md");
    assert.ok(index, "index créé");
    assert.deepEqual(app.vault.writes.map((w) => w.op), ["create"]);
    assert.match(app.vault.contents.get("Index du coffre.md"), /Contenu : 5 notes/);

    // Plusieurs changements rapprochés : une seule réécriture.
    const f = app.addNote("Nouvelle.md", { links: ["Accueil"] });
    app.vault.trigger("create", f);
    app.metadataCache.trigger("changed", f);
    app.metadataCache.trigger("changed", f);
    await sleep(80);
    assert.deepEqual(app.vault.writes.map((w) => w.op), ["create", "modify"]);
    assert.match(app.vault.contents.get("Index du coffre.md"), /### `Nouvelle\.md`/);

    // L'écriture de l'index ne relance rien.
    await sleep(80);
    assert.equal(app.vault.writes.length, 2);

    // Événement sur l'index lui-même : ignoré.
    app.metadataCache.trigger("changed", index);
    app.vault.trigger("modify", index);
    await sleep(80);
    assert.equal(app.vault.writes.length, 2);

    // Renommage et suppression.
    const renamed = app.removeFile("Nouvelle.md");
    app.addNote("Renommée.md", { links: ["Accueil"] });
    app.vault.trigger("rename", app.vault.getAbstractFileByPath("Renommée.md"), renamed.path);
    await sleep(80);
    let content = app.vault.contents.get("Index du coffre.md");
    assert.ok(content.includes("### `Renommée.md`") && !content.includes("### `Nouvelle.md`"));
    app.removeFile("Renommée.md");
    app.vault.trigger("delete", renamed);
    await sleep(80);
    content = app.vault.contents.get("Index du coffre.md");
    assert.ok(!content.includes("Renommée.md"));

    // Modification d'une Base : prise en compte.
    const base = app.addBase("Bases/Projets.base", "y2", { filters: 'statut == "fini"' });
    app.vault.trigger("modify", base);
    await sleep(80);
    assert.match(app.vault.contents.get("Index du coffre.md"), /- Résultat, sans filtre propre : 1 fichiers : `1 Projets\/Projet B\.md`/);
  } finally {
    await plugin.unload();
  }
});

test("module : pas de réécriture si seul l'horodatage changerait", async () => {
  const app = sampleVault();
  const plugin = await loadPlugin(app);
  try {
    assert.equal(await plugin.update({ manual: false }), true);
    assert.equal(await plugin.update({ manual: false }), false);
    assert.equal(app.vault.writes.length, 1);
    notices.length = 0;
    assert.equal(await plugin.update({ manual: true }), false);
    assert.ok(notices.includes("Index du coffre déjà à jour."));
  } finally {
    await plugin.unload();
  }
});

test("module : attend que Drive View ait monté le coffre", async () => {
  const app = sampleVault();
  const dv = { mounted: false, currentSyncState: "disconnected", mounter: { isMounted: () => dv.mounted } };
  app.plugins.plugins["drive-view"] = dv;
  const plugin = await loadPlugin(app);
  try {
    app.workspace.triggerLayoutReady();
    await sleep(60);
    assert.equal(app.vault.writes.length, 0, "rien tant que le coffre n'est pas monté");
    dv.mounted = true;
    dv.currentSyncState = "indexing";
    await sleep(60);
    assert.equal(app.vault.writes.length, 0, "rien pendant la liste initiale");
    dv.currentSyncState = "synced";
    await sleep(80);
    assert.equal(app.vault.writes.length, 1);
  } finally {
    await plugin.unload();
  }
});

test("module : coffre vide, index non écrit", async () => {
  const app = createApp();
  const plugin = await loadPlugin(app);
  try {
    assert.equal(await plugin.update({ manual: true }), false);
    assert.equal(app.vault.writes.length, 0);
  } finally {
    await plugin.unload();
  }
});

test("module : désactivation, plus aucune mise à jour", async () => {
  const app = sampleVault();
  const plugin = await loadPlugin(app);
  app.workspace.triggerLayoutReady();
  await plugin.unload();
  await sleep(60);
  assert.equal(app.vault.writes.length, 0);
  assert.equal(app.metadataCache.count("changed"), 0);
  assert.equal(app.vault.count("create"), 0);
  assert.equal(plugin.commands[0].name, "Mettre à jour l'index maintenant");
});
