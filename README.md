# Index du coffre

Module Obsidian qui tient à jour un fichier `Index du coffre.md` à la racine du coffre. Une IA (par exemple Claude avec son connecteur Google Drive) comprend la structure du coffre en lisant ce seul fichier.

## Contenu de l'index

- Pour chaque note : chemin, titre, propriétés du frontmatter, tags (frontmatter et texte), liens sortants, liens vers des notes absentes, rétroliens.
- Pour chaque Base (`.base`) : nom, filtres de la Base, puis pour chaque vue ses filtres et la liste des fichiers qui correspondent.

Les valeurs sont écrites en code (entre accents graves). Obsidian n'y voit ni liens ni tags, donc l'index ne modifie pas le graphe ni les rétroliens. L'index lui-même n'est jamais indexé.

## Métadonnées des fichiers et des dossiers

Les PDF, images, canvas, Bases et autres fichiers non Markdown n'ont pas de frontmatter, et les dossiers non plus. Leurs propriétés se décrivent dans un fichier `Métadonnées des fichiers.json` (dans « 3 Ressources » de préférence, sinon le plus proche de la racine du coffre, et créé dans « 3 Ressources » s'il n'existe pas), de la forme :

```json
{
  "fichiers": { "<chemin du fichier>": { "<propriété>": <valeur> } },
  "dossiers": { "<chemin du dossier>": { "<propriété>": <valeur> } }
}
```

Les propriétés d'un dossier forment sa « note d'état » : elles s'affichent comme celles d'une page, mais aucun fichier n'est créé dans le dossier. Exemple : `"1 Projets/Projet A": { "état": "Archivé" }`. Elles valent pour le dossier et tout son contenu.

Ces propriétés sont ajoutées à l'index pour chaque fichier décrit, et dans la liste `dossiers` pour chaque dossier décrit. Les liens `[[...]]` qu'elles contiennent comptent comme liens sortants du fichier, et donc comme rétroliens des notes visées. Dans le tableau, ces propriétés sont en lecture seule : elles se modifient avec le panneau « Propriétés du fichier » (voir plus bas) ou directement dans le fichier JSON.

## Panneau « Propriétés du fichier »

Tous les fichiers qui ne sont pas des notes (PDF, images, canvas, Bases…) ont leur propre panneau de propriétés, avec les mêmes champs que les notes : Résumé, Créé le, Format, Sujet, Méthode, Aréa, Casquette et Personnes. Les choix faits dans le panneau sont écrits dans `Métadonnées des fichiers.json`.

Les dossiers utilisent le même panneau, avec les champs État (avec les valeurs déjà utilisées en suggestion) et Résumé. Pour l'ouvrir, choisir « Propriétés et liaisons » dans le menu du dossier, la commande « Afficher les propriétés du dossier de la note ouverte », ou le bouton du panneau vide. Un dossier renommé ou déplacé garde sa note d'état, ainsi que les propriétés des fichiers qu'il contient.

- Pour les champs Format, Sujet, Méthode, Aréa, Casquette et Personnes, le panneau propose les pages qui existent déjà dans le dossier correspondant de `2 Domaines` (par exemple `2 Domaines/Personne`). Un nom qui n'existe pas encore crée la nouvelle page à cet endroit.
- Le panneau montre aussi les liens sortants du fichier et ses rétroliens (les notes qui pointent vers lui).
- Un fichier renommé ou déplacé garde ses propriétés.

Pour l'ouvrir, utiliser la commande « Index du coffre : Afficher les propriétés et liaisons du fichier », ou « Propriétés et liaisons » dans le menu du fichier (clic droit sur ordinateur, « ⋯ » puis « Propriétés et liaisons » sur iPhone). Sur ordinateur, le panneau s'ouvre aussi tout seul à l'ouverture d'un fichier qui n'est pas une note. La commande « Ouvrir automatiquement le panneau des propriétés… » active ou désactive ce comportement, appareil par appareil.

## Propriétés des pages en colonnes

Le tableau de `Index du coffre.md` affiche en colonnes les propriétés des pages : Créé le, Format, Sujet, Méthode, Aréa, Casquette et Personnes, en plus de Statut, Tags et Résumé. Elles valent pour les notes comme pour les fichiers décrits dans `Métadonnées des fichiers.json`. Les dossiers décrits y ont aussi une ligne, de type « Dossier ». La colonne Statut reprend la propriété `statut`, `status` ou `état`. Chaque colonne peut être masquée avec « ⋯ », puis « Propriétés affichées ».

## Mise à jour

Automatique, 5 secondes après la dernière création, modification, renommage ou suppression. Le fichier n'est réécrit que si son contenu change (la ligne « Mis à jour » seule ne compte pas), ce qui évite des allers-retours inutiles entre appareils. Commande manuelle : « Index du coffre : Mettre à jour l'index maintenant ».

Avec Drive View, le module attend que le coffre soit monté et listé avant d'écrire.

## Filtres des Bases

Obsidian ne permet pas à un module d'exécuter la requête d'une Base. Le module évalue donc lui-même les filtres. Pris en charge :

- `and`, `or`, `not`, `&&`, `||`, `!`, comparaisons, `+ - * / %`, listes `[...]`, `note.x`, `note["x"]`, propriété seule, `formula.x`.
- Fichier : `file.name`, `basename`, `path`, `folder`, `ext`, `size`, `ctime`, `mtime`, `properties`, `tags`, `links`, `embeds`, `backlinks`, et `hasTag`, `inFolder`, `hasLink`, `hasProperty`, `asLink`.
- Fonctions : `if`, `date`, `today`, `now`, `duration`, `link`, `file`, `list`, `number`, `max`, `min`.
- Méthodes de texte, de liste, de nombre, de lien et d'objet les plus courantes (`contains`, `containsAll`, `containsAny`, `startsWith`, `endsWith`, `isEmpty`, `lower`, `join`, `linksTo`, `keys`…).

Non pris en charge : `this` (dépend de l'endroit où la Base est affichée), expressions régulières, `filter`, `map`, `reduce`, `format` et quelques autres. Une Base ou une vue qui en utilise est signalée dans l'index au lieu de donner une liste fausse.

## Installation

Copier `plugin/manifest.json`, `plugin/main.js` et `plugin/styles.css` dans `<coffre>/.obsidian/plugins/index-coffre/`, puis activer « Index du coffre » dans Réglages, Modules complémentaires.

## Tests

`npm test` (Node 20 ou plus, aucune dépendance).
