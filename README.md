# Index du coffre

Module Obsidian qui tient à jour un fichier `Index du coffre.md` à la racine du coffre. Une IA (par exemple Claude avec son connecteur Google Drive) comprend la structure du coffre en lisant ce seul fichier.

## Contenu de l'index

- Pour chaque note : chemin, titre, propriétés (en-tête de la note ou `Métadonnées des fichiers.json`), tags (propriétés et texte), liens sortants, liens vers des notes absentes, rétroliens.
- Pour chaque Base (`.base`) : nom, filtres de la Base, puis pour chaque vue ses filtres et la liste des fichiers qui correspondent.

Les valeurs sont écrites en code (entre accents graves). Obsidian n'y voit ni liens ni tags, donc l'index ne modifie pas le graphe ni les rétroliens. L'index lui-même n'est jamais indexé.

## Métadonnées des fichiers et des dossiers

Les PDF, images, canvas, Bases et autres fichiers non Markdown n'ont pas de frontmatter, et les dossiers non plus. Leurs propriétés se décrivent dans un fichier `Métadonnées des fichiers.json` (dans « Ressources » de préférence, sinon le plus proche de la racine du coffre, et créé dans « Ressources » s'il n'existe pas), de la forme :

```json
{
  "fichiers": { "<chemin du fichier>": { "<propriété>": <valeur> } },
  "dossiers": { "<chemin du dossier>": { "<propriété>": <valeur> } }
}
```

Les propriétés d'un dossier forment sa « note d'état » : elles s'affichent comme celles d'une page, mais aucun fichier n'est créé dans le dossier. Exemple : `"1 Projets/Projet A": { "état": "Archivé" }`. Elles valent pour le dossier et tout son contenu.

Ces propriétés sont ajoutées à l'index pour chaque fichier décrit, et dans la liste `dossiers`, qui contient tous les dossiers du coffre. Les liens `[[...]]` qu'elles contiennent comptent comme liens sortants du fichier, et donc comme rétroliens des notes visées. Dans le tableau, ces propriétés sont en lecture seule : elles se modifient avec le panneau « Propriétés et rétroliens » (voir plus bas) ou directement dans le fichier JSON.

## Propriétés des notes dans le JSON

Par défaut, les propriétés des notes restent dans leur en-tête. Deux commandes changent cela pour tout le coffre :

- « Déplacer les propriétés des notes dans le JSON » copie chaque en-tête dans la partie `fichiers` de `Métadonnées des fichiers.json`, puis le retire de la note. La date de modification des notes est conservée.
- « Remettre les propriétés dans les notes » fait l'inverse. Une note dont les propriétés n'ont pas changé retrouve son en-tête d'origine au caractère près, grâce au fichier `En-têtes d'origine des notes.json` placé à côté du JSON.

Chaque commande demande une confirmation, puis écrit un rapport chiffré dans « 00 Boîte de réception ».

```json
{
  "proprietes_des_notes": "json",
  "notes_exclues": ["3 Ressources/Modèles"],
  "fichiers": { "<chemin de la note>.md": { "<propriété>": <valeur> } }
}
```

- `proprietes_des_notes` est écrit par la commande. Il vaut pour tous les appareils, puisqu'il est dans le coffre.
- `notes_exclues` liste les dossiers et les notes qui gardent leur en-tête, par exemple les modèles.
- Une note qui reçoit un en-tête d'un autre outil est lue normalement : les deux sources sont réunies. L'en-tête est absorbé dans le JSON à la première modification depuis le panneau, ou en relançant la commande.
- Une note dont l'en-tête n'est pas du YAML valide n'est pas modifiée. Elle est citée dans le rapport.
- Si le JSON est vide, illisible ou absent alors que des propriétés sont connues, rien n'est écrit et les dernières valeurs connues restent affichées.
- La commande refuse de démarrer si un module qui lit les propriétés est trop ancien (Liaisons réciproques avant 0.2.0, Propriétés de domaine avant 0.2.0, Sélection multiple avant 0.4.0, Graphe du coffre avant 0.16.0).

Les dossiers à la racine du coffre (`Domaines`, `Ressources`, `Inbox`…) sont reconnus quel que soit le numéro placé devant leur nom : « 2 Domaines » et « 02 Domaines » sont le même dossier. Cela vaut aussi pour `notes_exclues`.

Les autres modules lisent et écrivent par `app.plugins.plugins["index-coffre"].api` (`dansJson`, `dansLeJson`, `lire`, `modifier`, `creer`, `copier`, `rediriger`), affichent un dossier ou un fichier dans le panneau avec `montrer(chemin)` et suivent l'événement `index-coffre:proprietes`.

Le dossier `modeles` contient les modèles Templater adaptés. `Ressource.md` fonctionne dans les deux cas.

## Archives

Une note, un fichier ou un dossier est archivé quand sa propriété `état` vaut `Archivé`. Rien n'est déplacé ni supprimé : l'élément est seulement masqué dans l'explorateur de fichiers et dans le graphe (module « Graphe du coffre » 0.17.0). À l'ouverture d'Obsidian, les archives sont masquées. Le bouton en forme de boîte, en haut de l'explorateur, les affiche ou les masque partout.

Sur ordinateur, le module vérifie les archives une minute après l'ouverture, puis une fois par jour :

- un fichier pas modifié depuis plus de 2 mois est archivé (date de modification du fichier sur l'ordinateur) ;
- une note vide (sans texte, sans propriété remplie et sans lien) créée depuis plus de 7 jours est archivée. `créé` et `type`, remplis tout seuls, ne comptent pas ;
- si plusieurs notes ont le même texte, la plus récemment modifiée reste active et les autres sont archivées ;
- un dossier est archivé quand tout son contenu l'est.

Ne sont jamais archivés automatiquement : « Inbox » (ou « Boîte de réception »), « Domaines » (sauf les pages de catégorie vides et reliées à rien), les dossiers de `notes_exclues`, les fichiers JSON et l'index.

Une archive automatique est retirée dès que le fichier est modifié, ou que son motif disparaît (page de catégorie reliée de nouveau, note d'origine d'un doublon supprimée). Une archive faite à la main n'est jamais retirée toute seule. Un élément désarchivé à la main n'est plus jamais archivé tout seul, et pour un dossier cela vaut pour tout son contenu.

La partie `archives` du JSON garde le mode (`auto`, `manuel` ou `actif`), la date et le motif de chaque archive, ainsi que l'état d'avant :

```json
{
  "archives": { "<chemin>": { "mode": "auto", "le": "2026-12-23 17:00:00", "motif": "anciennete", "avant": "En cours" } }
}
```

Commandes : « Vérifier les archives maintenant », « Afficher ou masquer les archives », et « Retirer toutes les archives automatiques et suspendre l'archivage » (retour arrière complet).

Les autres modules lisent `app.plugins.plugins["index-coffre"].api.archives` (`affichees`, `afficher`, `estArchive`, `estMasque`) et suivent l'événement `index-coffre:archives`.

## Panneau « Propriétés et rétroliens »

Les notes, tous les autres fichiers (PDF, images, canvas, Bases…) et les dossiers partagent un même panneau de propriétés, avec ces champs : État (et un bouton pour archiver ou désarchiver), Résumé, Créé le, Format, Sujet, Méthode, Aréa, Casquette et Personnes. Les choix faits dans le panneau sont écrits dans `Métadonnées des fichiers.json`. Pour une note, ils sont écrits dans son en-tête tant que la commande de déplacement n'a pas été lancée.

Un clic sur un dossier dans l'explorateur affiche ses propriétés. La flèche qui déplie le dossier garde son seul rôle. Les propriétés du dossier restent affichées quand ce clic ouvre aussi la page du dossier ou sa note du même nom (module « Graphe du coffre »). Un clic sur un fichier, ou l'ouverture d'un autre fichier, les remplace. Le menu du dossier et la commande « Afficher les propriétés du dossier de la note ouverte » l'affichent aussi. Un dossier renommé ou déplacé garde sa note d'état, ainsi que les propriétés des fichiers qu'il contient.

- Un clic dans un champ propose les valeurs déjà utilisées dans le coffre, et la saisie les filtre sans tenir compte des accents ni des majuscules. Les plus utilisées viennent en premier.
- Pour les champs Format, Sujet, Méthode, Aréa, Casquette et Personnes, ces valeurs sont les pages du dossier correspondant de `Domaines` (par exemple `Domaines/Personne`). « Créer « … » » ajoute une nouvelle page à cet endroit.
- Le panneau montre aussi les liens sortants du fichier et ses rétroliens (les notes qui pointent vers lui).
- Un fichier renommé ou déplacé garde ses propriétés.

Pour l'ouvrir, utiliser la commande « Index du coffre : Afficher les propriétés et rétroliens », ou « Propriétés et rétroliens » dans le menu du fichier (clic droit sur ordinateur, « ⋯ » puis « Propriétés et rétroliens » sur iPhone). Sur ordinateur, le panneau s'ouvre aussi tout seul à l'ouverture d'un fichier qui n'est pas une note et au clic sur un dossier. La commande « Ouvrir automatiquement le panneau des propriétés… » active ou désactive ce comportement, appareil par appareil.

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
