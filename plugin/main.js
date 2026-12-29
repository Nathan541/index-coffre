/*
 * Index du coffre : module Obsidian qui tient à jour un index JSON à la racine du coffre.
 *
 * Pour chaque note : chemin, titre, propriétés, tags, liens sortants et rétroliens.
 * Pour chaque Base (.base) : nom, filtres et notes qui correspondent, vue par vue.
 *
 * Écrit « Index du coffre.json » (lu par une IA, par exemple Claude avec son connecteur Google Drive)
 * et affiche ce JSON en tableaux dans « Index du coffre.md » via un bloc de code « index-coffre ».
 *
 * Fonctionne sur ordinateur et sur mobile : seulement l'API d'Obsidian, rien de Node ni d'Electron.
 */
"use strict";

const obsidian = require("obsidian");

const LOG = "[Index du coffre]";
const INDEX_PATH = "Index du coffre.md";
const JSON_PATH = "Index du coffre.json";
const DELAY_MS = 5000;
const DATE_LINE_PREFIX = "Mis à jour : ";
// Fichier central des propriétés des notes, des autres fichiers (PDF, images…) et des dossiers, cherché partout dans le coffre.
// Forme : { "proprietes_des_notes": "json", "notes_exclues": ["<dossier ou note>"],
//           "fichiers": { "<chemin du fichier ou de la note>": { "<propriété>": <valeur>, ... } },
//           "dossiers": { "<chemin du dossier>": { "<propriété>": <valeur>, ... } } }.
// « proprietes_des_notes » vaut « json » après la commande « Déplacer les propriétés des notes dans le JSON » :
// les propriétés des notes sont alors écrites ici et plus dans l'en-tête des notes. Sans cette clé, rien ne change
// pour les notes. La clé est dans ce fichier, et pas dans les réglages du module, pour valoir sur tous les appareils.
const META_NAME = "Métadonnées des fichiers.json";
// Dossiers à la racine du coffre, sans le numéro placé devant leur nom : « 2 Domaines », « 02 Domaines » et
// « Domaines » sont le même dossier. Changer la numérotation ne casse donc rien.
const RESOURCES = "Ressources";
const DOMAINS = "Domaines";
const INBOXES = ["Inbox", "Boîte de réception"];
const rootless = (path) => String(path).normalize("NFC").replace(/^\d+\s+/, "");
const isDefaultMeta = (path) => rootless(path) === `${RESOURCES}/${META_NAME}`.normalize("NFC");
const NOTES_KEY = "proprietes_des_notes";
const NOTES_JSON = "json";
const EXCLUDED_KEY = "notes_exclues";
// Partie du JSON qui dit, pour chaque archive, si elle est automatique ou faite à la main, et depuis quand.
const ARCHIVES_KEY = "archives";
// Les modèles gardent leur en-tête : il sert à créer les nouvelles notes.
const DEFAULT_EXCLUDED = ["3 Ressources/Modèles"];
// En-têtes d'origine, au caractère près, pour pouvoir revenir en arrière.
const HEADERS_NAME = "En-têtes d'origine des notes.json";
// Événement envoyé quand des propriétés changent dans le JSON (écouté par les autres modules).
const PROPS_EVENT = "index-coffre:proprietes";

// ---------------------------------------------------------------------------
// Expressions des filtres de Bases
// ---------------------------------------------------------------------------

// Fonction ou syntaxe que ce module ne sait pas évaluer : la Base entière est signalée.
class UnsupportedError extends Error {}
// Erreur sur une note précise (par exemple propriété absente) : la note ne correspond pas.
class EvalError extends Error {}

const OPERATORS = ["==", "!=", ">=", "<=", "&&", "||", ">", "<", "!", "+", "-", "*", "/", "%", "(", ")", "[", "]", ",", "."];

function tokenize(src) {
  const tokens = [];
  let i = 0;
  const text = String(src);
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let out = "";
      while (j < text.length && text[j] !== c) {
        if (text[j] === "\\" && j + 1 < text.length) {
          const n = text[j + 1];
          out += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
        } else {
          out += text[j++];
        }
      }
      if (j >= text.length) throw new UnsupportedError("texte entre guillemets non fermé");
      tokens.push({ type: "str", value: out });
      i = j + 1;
      continue;
    }
    const num = /^\d+(\.\d+)?/.exec(text.slice(i));
    if (num) {
      tokens.push({ type: "num", value: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_$À-￿][\w$À-￿]*/.exec(text.slice(i));
    if (id) {
      tokens.push({ type: "id", value: id[0] });
      i += id[0].length;
      continue;
    }
    const op = OPERATORS.find((o) => text.startsWith(o, i));
    if (op) {
      tokens.push({ type: "op", value: op });
      i += op.length;
      continue;
    }
    throw new UnsupportedError(`caractère « ${c} »`);
  }
  return tokens;
}

const BINARY = {
  "||": 1,
  "&&": 2,
  "==": 3,
  "!=": 3,
  "<": 4,
  ">": 4,
  "<=": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6
};

function parseExpression(src) {
  const tokens = tokenize(src);
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (v) => peek() && peek().type === "op" && peek().value === v;
  const expectOp = (v) => {
    if (!isOp(v)) throw new UnsupportedError(`« ${v} » attendu`);
    pos++;
  };

  function parsePrimary() {
    const tok = tokens[pos++];
    if (!tok) throw new UnsupportedError("expression incomplète");
    if (tok.type === "num" || tok.type === "str") return { t: "lit", v: tok.value };
    if (tok.type === "id") {
      if (tok.value === "true") return { t: "lit", v: true };
      if (tok.value === "false") return { t: "lit", v: false };
      if (tok.value === "null") return { t: "lit", v: null };
      return { t: "id", name: tok.value };
    }
    if (tok.value === "(") {
      const inner = parseBinary(0);
      expectOp(")");
      return inner;
    }
    if (tok.value === "[") {
      const items = [];
      if (!isOp("]")) {
        do {
          items.push(parseBinary(0));
        } while (isOp(",") && ++pos);
      }
      expectOp("]");
      return { t: "list", items };
    }
    if (tok.value === "!" || tok.value === "-") return { t: "unary", op: tok.value, arg: parseUnary() };
    throw new UnsupportedError(`« ${tok.value} » inattendu`);
  }

  function parsePostfix(node) {
    for (;;) {
      if (isOp(".")) {
        pos++;
        const name = tokens[pos++];
        if (!name || name.type !== "id") throw new UnsupportedError("nom attendu après « . »");
        node = { t: "member", obj: node, name: name.value };
      } else if (isOp("[")) {
        pos++;
        const idx = parseBinary(0);
        expectOp("]");
        node = { t: "index", obj: node, idx };
      } else if (isOp("(")) {
        pos++;
        const args = [];
        if (!isOp(")")) {
          do {
            args.push(parseBinary(0));
          } while (isOp(",") && ++pos);
        }
        expectOp(")");
        node = { t: "call", callee: node, args };
      } else {
        return node;
      }
    }
  }

  function parseUnary() {
    if (isOp("!") || isOp("-")) {
      const op = tokens[pos++].value;
      return { t: "unary", op, arg: parseUnary() };
    }
    return parsePostfix(parsePrimary());
  }

  function parseBinary(minPrec) {
    let left = parseUnary();
    for (;;) {
      const tok = peek();
      if (!tok || tok.type !== "op" || !BINARY[tok.value] || BINARY[tok.value] <= minPrec) return left;
      pos++;
      const right = parseBinary(BINARY[tok.value]);
      left = { t: "bin", op: tok.value, l: left, r: right };
    }
  }

  const ast = parseBinary(0);
  if (pos < tokens.length) throw new UnsupportedError(`« ${tokens[pos].value} » inattendu`);
  return ast;
}

// Valeurs particulières.
class FileRef {
  constructor(file) {
    this.file = file;
  }
}
class LinkRef {
  constructor(path, raw) {
    this.path = path; // chemin résolu, ou null si la cible n'existe pas
    this.raw = raw;
  }
}
const FORMULA_NS = { formulaNamespace: true };

const LINK_RE = /^!?\[\[([^\]|#^]*)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]$/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof FileRef) && !(v instanceof LinkRef);
}

// Durées acceptées par les Bases : « 1 week », « 2d », « 1M »…
const UNITS = {
  y: "y", year: "y", years: "y",
  M: "M", month: "M", months: "M",
  d: "d", day: "d", days: "d",
  w: "w", week: "w", weeks: "w",
  h: "h", hour: "h", hours: "h",
  m: "m", minute: "m", minutes: "m",
  s: "s", second: "s", seconds: "s"
};
function parseDuration(text) {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*([A-Za-z]+)\s*$/.exec(String(text));
  if (!m || !UNITS[m[2]]) return null;
  return { amount: Number(m[1]), unit: UNITS[m[2]] };
}
function addDuration(date, dur, sign) {
  const d = new Date(date.getTime());
  const n = dur.amount * sign;
  switch (dur.unit) {
    case "y":
      d.setFullYear(d.getFullYear() + n);
      break;
    case "M":
      d.setMonth(d.getMonth() + n);
      break;
    case "w":
      d.setDate(d.getDate() + 7 * n);
      break;
    case "d":
      d.setDate(d.getDate() + n);
      break;
    case "h":
      return new Date(d.getTime() + n * 3600000);
    case "m":
      return new Date(d.getTime() + n * 60000);
    case "s":
      return new Date(d.getTime() + n * 1000);
  }
  return d;
}
function parseDate(text) {
  if (typeof text !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text.trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
}
function startOfToday(now) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (typeof v === "number" && Number.isNaN(v)) return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}
function isEmptyValue(v) {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return false;
}

// Méthodes connues : un nom absent de cette liste rend la Base « non prise en charge ».
const KNOWN_METHODS = new Set([
  "hasTag", "inFolder", "hasLink", "hasProperty", "asLink", "asFile", "linksTo",
  "contains", "containsAll", "containsAny", "startsWith", "endsWith", "isEmpty", "lower", "upper",
  "trim", "title", "split", "replace", "slice", "reverse", "repeat", "join", "unique", "flat",
  "abs", "ceil", "floor", "round", "toFixed", "isTruthy", "toString", "isType", "keys", "values", "date"
]);
const KNOWN_FUNCTIONS = new Set(["if", "date", "today", "now", "link", "file", "list", "number", "max", "min", "duration"]);

// Évalue les expressions pour une note, avec l'environnement commun à tout le coffre.
class Evaluator {
  constructor(env, file, formulas) {
    this.env = env;
    this.file = file;
    this.formulas = formulas || {};
    this.formulaStack = [];
    this.props = env.propsOf(file);
  }

  toValue(v) {
    if (typeof v === "string") {
      const m = LINK_RE.exec(v.trim());
      if (m) return this.env.makeLink(m[1], this.file.path);
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => this.toValue(x));
    return v === undefined ? null : v;
  }

  eval(node) {
    switch (node.t) {
      case "lit":
        return node.v;
      case "list":
        return node.items.map((n) => this.eval(n));
      case "id":
        return this.identifier(node.name);
      case "member":
        return this.member(this.eval(node.obj), node.name);
      case "index": {
        const obj = this.eval(node.obj);
        const key = this.eval(node.idx);
        if (Array.isArray(obj) && typeof key === "number") return obj[key] === undefined ? null : obj[key];
        return this.member(obj, String(key));
      }
      case "call":
        return this.call(node);
      case "unary": {
        const v = this.eval(node.arg);
        if (node.op === "!") return !truthy(v);
        if (typeof v !== "number") throw new EvalError("nombre attendu");
        return -v;
      }
      case "bin":
        return this.binary(node);
    }
    throw new UnsupportedError("expression inconnue");
  }

  identifier(name) {
    if (name === "file") return new FileRef(this.file);
    if (name === "note") return this.props;
    if (name === "formula") return FORMULA_NS;
    if (name === "this") throw new UnsupportedError("« this » (dépend de l'endroit où la Base est affichée)");
    return this.toValue(Object.prototype.hasOwnProperty.call(this.props, name) ? this.props[name] : null);
  }

  member(obj, name) {
    if (obj === FORMULA_NS) return this.formula(name);
    if (obj instanceof FileRef) return this.fileField(obj.file, name);
    if (obj === null || obj === undefined) return null;
    if ((typeof obj === "string" || Array.isArray(obj)) && name === "length") return obj.length;
    if (obj instanceof Date) {
      const fields = { year: obj.getFullYear(), month: obj.getMonth() + 1, day: obj.getDate(), hour: obj.getHours(), minute: obj.getMinutes(), second: obj.getSeconds() };
      if (name in fields) return fields[name];
      throw new UnsupportedError(`champ de date « ${name} »`);
    }
    if (isPlainObject(obj)) return this.toValue(Object.prototype.hasOwnProperty.call(obj, name) ? obj[name] : null);
    return null;
  }

  formula(name) {
    if (!Object.prototype.hasOwnProperty.call(this.formulas, name)) return null;
    if (this.formulaStack.includes(name)) throw new UnsupportedError(`formule circulaire « ${name} »`);
    this.formulaStack.push(name);
    try {
      return this.eval(this.env.parse(this.formulas[name]));
    } finally {
      this.formulaStack.pop();
    }
  }

  fileField(file, name) {
    const env = this.env;
    switch (name) {
      case "name":
        return file.name;
      case "basename":
        return file.basename;
      case "path":
        return file.path;
      case "folder":
        return file.parent ? (file.parent.path === "/" ? "" : file.parent.path) : folderOf(file.path);
      case "ext":
        return file.extension;
      case "size":
        return file.stat ? file.stat.size : null;
      case "ctime":
        return file.stat ? new Date(file.stat.ctime) : null;
      case "mtime":
        return file.stat ? new Date(file.stat.mtime) : null;
      case "properties":
        return env.propsOf(file);
      case "tags":
        return env.tagsOf(file);
      case "links":
        return env.linksOf(file);
      case "embeds":
        return env.embedsOf(file);
      case "backlinks":
        // Seulement les fichiers : un dossier décrit ou un fichier disparu n'a pas de FileRef.
        return (env.backlinks.get(file.path) || []).map((p) => env.fileAt(p)).filter(Boolean).map((f) => new FileRef(f));
      case "file":
        return new FileRef(file);
    }
    throw new UnsupportedError(`champ « file.${name} »`);
  }

  call(node) {
    const callee = node.callee;
    if (callee.t === "id") return this.globalCall(callee.name, node.args);
    if (callee.t !== "member") throw new UnsupportedError("appel de fonction");
    if (!KNOWN_METHODS.has(callee.name)) throw new UnsupportedError(`fonction « ${callee.name}() »`);
    const target = this.eval(callee.obj);
    const args = node.args.map((a) => this.eval(a));
    return this.method(target, callee.name, args);
  }

  globalCall(name, argNodes) {
    if (!KNOWN_FUNCTIONS.has(name)) throw new UnsupportedError(`fonction « ${name}() »`);
    if (name === "if") {
      const cond = this.eval(argNodes[0]);
      if (truthy(cond)) return argNodes[1] ? this.eval(argNodes[1]) : null;
      return argNodes[2] ? this.eval(argNodes[2]) : null;
    }
    const args = argNodes.map((a) => this.eval(a));
    switch (name) {
      case "today":
        return startOfToday(this.env.now);
      case "now":
        return new Date(this.env.now.getTime());
      case "date": {
        if (args[0] instanceof Date) return args[0];
        const d = parseDate(args[0]);
        if (!d) throw new EvalError("date invalide");
        return d;
      }
      case "duration": {
        const d = parseDuration(args[0]);
        if (!d) throw new EvalError("durée invalide");
        return d;
      }
      case "link":
        if (args[0] instanceof FileRef) return new LinkRef(args[0].file.path, args[0].file.path);
        if (args[0] instanceof LinkRef) return args[0];
        return this.env.makeLink(stripBrackets(String(args[0])), this.file.path);
      case "file": {
        const target = args[0] instanceof LinkRef ? args[0].path : args[0] instanceof FileRef ? args[0].file.path : this.env.resolvePath(stripBrackets(String(args[0])), this.file.path);
        const f = target ? this.env.fileAt(target) : null;
        return f ? new FileRef(f) : null;
      }
      case "list":
        return Array.isArray(args[0]) ? args[0] : [args[0]];
      case "number": {
        const v = args[0];
        if (typeof v === "number") return v;
        if (typeof v === "boolean") return v ? 1 : 0;
        if (v instanceof Date) return v.getTime();
        const n = Number(v);
        if (v === null || v === "" || Number.isNaN(n)) throw new EvalError("nombre invalide");
        return n;
      }
      case "max":
        return Math.max(...args.map(Number));
      case "min":
        return Math.min(...args.map(Number));
    }
    throw new UnsupportedError(`fonction « ${name}() »`);
  }

  method(target, name, args) {
    // Méthodes valables pour tous les types.
    if (name === "isTruthy") return truthy(target);
    if (name === "isEmpty") return isEmptyValue(target);
    if (name === "toString") return displayValue(target);
    if (name === "isType") return typeOf(target) === String(args[0]).toLowerCase();
    if (target === null || target === undefined) throw new EvalError("valeur vide");

    if (target instanceof FileRef) return this.fileMethod(target.file, name, args);
    if (target instanceof LinkRef) {
      if (name === "asFile") {
        const f = target.path ? this.env.fileAt(target.path) : null;
        return f ? new FileRef(f) : null;
      }
      if (name === "linksTo") {
        if (!target.path) return false;
        const f = this.env.fileAt(target.path);
        return f ? this.fileMethod(f, "hasLink", args) : false;
      }
      throw new EvalError("méthode non disponible pour un lien");
    }
    if (typeof target === "string") {
      const s = target;
      switch (name) {
        case "contains":
          return s.includes(String(args[0]));
        case "containsAll":
          return args.every((a) => s.includes(String(a)));
        case "containsAny":
          return args.some((a) => s.includes(String(a)));
        case "startsWith":
          return s.startsWith(String(args[0]));
        case "endsWith":
          return s.endsWith(String(args[0]));
        case "lower":
          return s.toLowerCase();
        case "upper":
          return s.toUpperCase();
        case "trim":
          return s.trim();
        case "title":
          return s.replace(/(^|\s)(\S)/g, (m, a, b) => a + b.toUpperCase());
        case "split":
          return s.split(String(args[0]));
        case "replace":
          return s.split(String(args[0])).join(String(args[1] === undefined ? "" : args[1]));
        case "slice":
          return s.slice(args[0], args[1]);
        case "reverse":
          return s.split("").reverse().join("");
        case "repeat":
          return s.repeat(Number(args[0]));
      }
      throw new EvalError("méthode non disponible pour un texte");
    }
    if (Array.isArray(target)) {
      const has = (x) => target.some((y) => this.env.equals(y, x, this.file.path));
      switch (name) {
        case "contains":
          return has(args[0]);
        case "containsAll":
          return args.every(has);
        case "containsAny":
          return args.some(has);
        case "join":
          return target.map(displayValue).join(args[0] === undefined ? ", " : String(args[0]));
        case "unique":
          return target.filter((x, i) => target.findIndex((y) => this.env.equals(x, y, this.file.path)) === i);
        case "reverse":
          return target.slice().reverse();
        case "slice":
          return target.slice(args[0], args[1]);
        case "flat":
          return target.flat();
      }
      throw new EvalError("méthode non disponible pour une liste");
    }
    if (typeof target === "number") {
      switch (name) {
        case "abs":
          return Math.abs(target);
        case "ceil":
          return Math.ceil(target);
        case "floor":
          return Math.floor(target);
        case "round": {
          const k = Math.pow(10, Number(args[0] || 0));
          return Math.round(target * k) / k;
        }
        case "toFixed":
          return target.toFixed(Number(args[0] || 0));
      }
      throw new EvalError("méthode non disponible pour un nombre");
    }
    if (target instanceof Date) {
      if (name === "date") return startOfToday(target);
      throw new EvalError("méthode non disponible pour une date");
    }
    if (isPlainObject(target)) {
      if (name === "keys") return Object.keys(target);
      if (name === "values") return Object.values(target).map((v) => this.toValue(v));
    }
    throw new EvalError("méthode non disponible");
  }

  fileMethod(file, name, args) {
    const env = this.env;
    switch (name) {
      case "hasTag": {
        const tags = env.tagsOf(file).map((t) => t.replace(/^#/, "").toLowerCase());
        return args.some((a) => {
          const want = String(a).replace(/^#/, "").toLowerCase();
          return tags.some((t) => t === want || t.startsWith(`${want}/`));
        });
      }
      case "inFolder": {
        const folder = String(args[0] || "").replace(/^\/+|\/+$/g, "");
        if (!folder) return true;
        return file.path.startsWith(`${folder}/`);
      }
      case "hasLink": {
        const target = args[0];
        let path;
        if (target instanceof FileRef) path = target.file.path;
        else if (target instanceof LinkRef) path = target.path || target.raw;
        else if (target === null || target === undefined) return false;
        else path = env.resolvePath(stripBrackets(String(target)), file.path) || stripBrackets(String(target));
        const resolved = env.resolvedLinks[file.path] || {};
        if (Object.prototype.hasOwnProperty.call(resolved, path)) return true;
        const unresolved = env.unresolvedLinks[file.path] || {};
        return Object.prototype.hasOwnProperty.call(unresolved, path);
      }
      case "hasProperty":
        return Object.prototype.hasOwnProperty.call(env.propsOf(file), String(args[0]));
      case "asLink":
        return new LinkRef(file.path, file.path);
    }
    throw new EvalError("méthode non disponible pour un fichier");
  }

  binary(node) {
    const op = node.op;
    if (op === "&&") return truthy(this.eval(node.l)) && truthy(this.eval(node.r));
    if (op === "||") return truthy(this.eval(node.l)) || truthy(this.eval(node.r));
    const a = this.eval(node.l);
    const b = this.eval(node.r);
    const env = this.env;
    switch (op) {
      case "==":
        return env.equals(a, b, this.file.path);
      case "!=":
        return !env.equals(a, b, this.file.path);
      case "<":
      case ">":
      case "<=":
      case ">=": {
        const c = compare(a, b);
        if (c === null) return false;
        return op === "<" ? c < 0 : op === ">" ? c > 0 : op === "<=" ? c <= 0 : c >= 0;
      }
      case "+":
      case "-": {
        const sign = op === "+" ? 1 : -1;
        const dateA = a instanceof Date ? a : null;
        if (dateA) {
          if (b instanceof Date && sign === -1) return dateA.getTime() - b.getTime();
          const dur = b && typeof b === "object" && b.unit ? b : parseDuration(b);
          if (!dur) throw new EvalError("durée invalide");
          return addDuration(dateA, dur, sign);
        }
        if (typeof a === "number" && typeof b === "number") return a + sign * b;
        if (op === "+" && (typeof a === "string" || typeof b === "string")) return displayValue(a) + displayValue(b);
        throw new EvalError("calcul impossible");
      }
      case "*":
      case "/":
      case "%": {
        if (typeof a !== "number" || typeof b !== "number") {
          if (a && typeof a === "object" && a.unit && typeof b === "number" && op === "*") return { amount: a.amount * b, unit: a.unit };
          throw new EvalError("calcul impossible");
        }
        return op === "*" ? a * b : op === "/" ? a / b : a % b;
      }
    }
    throw new UnsupportedError(`opérateur « ${op} »`);
  }
}

function typeOf(v) {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "list";
  if (v instanceof Date) return "date";
  if (v instanceof FileRef) return "file";
  if (v instanceof LinkRef) return "link";
  if (isPlainObject(v)) return "object";
  return typeof v;
}

function compare(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  if (a instanceof Date || b instanceof Date) {
    const da = a instanceof Date ? a : parseDate(String(a));
    const db = b instanceof Date ? b : parseDate(String(b));
    if (!da || !db) return null;
    return da.getTime() - db.getTime();
  }
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "" && !Number.isNaN(Number(b))) return a - Number(b);
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "" && !Number.isNaN(Number(a))) return Number(a) - b;
  return null;
}

function stripBrackets(text) {
  const m = LINK_RE.exec(String(text).trim());
  return m ? m[1] : String(text).trim();
}
function folderOf(path) {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}
function displayValue(v) {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  if (v instanceof FileRef) return v.file.path;
  if (v instanceof LinkRef) return v.path || v.raw;
  if (Array.isArray(v)) return v.map(displayValue).join(", ");
  if (isPlainObject(v)) return JSON.stringify(v);
  return String(v);
}

// Arbre de filtres d'une Base : texte, ou objet { and | or | not : [...] }.
function evalFilterTree(filter, evaluator) {
  if (filter === null || filter === undefined) return true;
  if (typeof filter === "string") {
    try {
      return truthy(evaluator.eval(evaluator.env.parse(filter)));
    } catch (err) {
      if (err instanceof EvalError) return false;
      throw err;
    }
  }
  if (typeof filter === "object" && !Array.isArray(filter)) {
    if (Array.isArray(filter.and)) return filter.and.every((f) => evalFilterTree(f, evaluator));
    if (Array.isArray(filter.or)) return filter.or.some((f) => evalFilterTree(f, evaluator));
    if (Array.isArray(filter.not)) return !filter.not.some((f) => evalFilterTree(f, evaluator));
  }
  throw new UnsupportedError("forme de filtre inconnue");
}

// Vérifie toute la syntaxe d'un arbre de filtres, une fois, avant de l'appliquer aux notes.
function checkFilterTree(filter, env) {
  if (filter === null || filter === undefined) return;
  if (typeof filter === "string") {
    env.parse(filter);
    return;
  }
  if (typeof filter === "object" && !Array.isArray(filter)) {
    const list = filter.and || filter.or || filter.not;
    if (Array.isArray(list)) {
      list.forEach((f) => checkFilterTree(f, env));
      return;
    }
  }
  throw new UnsupportedError("forme de filtre inconnue");
}

function filterToText(filter) {
  if (filter === null || filter === undefined) return "";
  if (typeof filter === "string") return filter.trim();
  if (Array.isArray(filter.and)) return filter.and.map((f) => `(${filterToText(f)})`).join(" && ");
  if (Array.isArray(filter.or)) return filter.or.map((f) => `(${filterToText(f)})`).join(" || ");
  if (Array.isArray(filter.not)) return `!(${filter.not.map((f) => `(${filterToText(f)})`).join(" || ")})`;
  return JSON.stringify(filter);
}

// ---------------------------------------------------------------------------
// Construction de l'index
// ---------------------------------------------------------------------------

function comparePaths(a, b) {
  // Comparaison simple, identique sur Mac et sur iPhone (pas de règles de langue).
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanFrontmatter(fm) {
  const out = {};
  if (!fm || typeof fm !== "object") return out;
  for (const key of Object.keys(fm)) {
    if (key === "position") continue;
    out[key] = fm[key];
  }
  return out;
}

// Cibles des liens [[...]] trouvés dans une valeur de propriété (texte, liste ou objet).
function linksInValue(v, out) {
  const list = out || [];
  if (typeof v === "string") {
    const re = /!?\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;
    let m;
    while ((m = re.exec(v))) {
      const target = m[1].trim();
      if (target) list.push(target);
    }
  } else if (Array.isArray(v)) {
    for (const x of v) linksInValue(x, list);
  } else if (isPlainObject(v)) {
    for (const x of Object.values(v)) linksInValue(x, list);
  }
  return list;
}

// Dossier à la racine du coffre, quel que soit son numéro. null s'il n'existe pas.
function rootFolder(app, ...names) {
  const root = app.vault.getRoot();
  return root.children.find((f) => f instanceof obsidian.TFolder && names.includes(rootless(f.name))) || null;
}

function isFolder(app, path) {
  return !!path && app.vault.getAbstractFileByPath(path) instanceof obsidian.TFolder;
}

// Sépare les entrées du fichier de métadonnées : fichiers d'un côté, dossiers de l'autre.
// Une entrée de dossier rangée par erreur dans « fichiers » est reconnue et traitée comme un dossier.
function splitMeta(app, data) {
  const entries = {};
  const folders = {};
  const fichiers = data && isPlainObject(data.fichiers) ? data.fichiers : {};
  const dossiers = data && isPlainObject(data.dossiers) ? data.dossiers : {};
  for (const [path, props] of Object.entries(fichiers)) {
    if (isFolder(app, path) && !Object.prototype.hasOwnProperty.call(dossiers, path)) folders[path] = props;
    else entries[path] = props;
  }
  for (const [path, props] of Object.entries(dossiers)) folders[path] = props;
  return {
    entries,
    folders,
    archives: data && isPlainObject(data[ARCHIVES_KEY]) ? data[ARCHIVES_KEY] : {},
    notesInJson: !!data && data[NOTES_KEY] === NOTES_JSON,
    excluded: data && Array.isArray(data[EXCLUDED_KEY]) ? data[EXCLUDED_KEY].filter((x) => typeof x === "string" && x) : DEFAULT_EXCLUDED.slice()
  };
}

const isNotePath = (path) => /\.md$/i.test(String(path));

// Vrai si la note garde son en-tête : page de l'index, modèles et exceptions listées dans le JSON.
function keepsHeader(path, excluded) {
  if (path === INDEX_PATH) return true;
  return (excluded || DEFAULT_EXCLUDED).some((e) => inFolder(rootless(path), rootless(e.replace(/\/+$/, ""))));
}

// Réunit les propriétés du JSON et celles d'un en-tête encore présent (note pas encore déplacée, ou note
// écrite depuis par un autre outil). L'en-tête, plus récent, l'emporte s'il est rempli. Les listes sont réunies.
function mergeProps(json, header) {
  const out = Object.assign({}, json || {});
  for (const k of Object.keys(header || {})) {
    const h = header[k];
    if (!Object.prototype.hasOwnProperty.call(out, k) || isEmptyValue(out[k])) out[k] = h;
    else if (Array.isArray(h) && Array.isArray(out[k])) {
      const seen = new Set(out[k].map((x) => JSON.stringify(x)));
      out[k] = out[k].concat(h.filter((x) => !seen.has(JSON.stringify(x))));
    } else if (!isEmptyValue(h)) out[k] = h;
  }
  return out;
}

// Vrai si la valeur est gardée telle quelle par le JSON.
function jsonSafe(v) {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(jsonSafe);
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) return Object.values(v).every(jsonSafe);
  return false;
}
function sameValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue(a[k], b[k]));
  }
  return false;
}

// Sépare l'en-tête (« --- … --- », retour à la ligne compris) du reste de la note. null s'il n'y en a pas.
function splitHeader(text) {
  let end = -1;
  let yaml = "";
  if (typeof obsidian.getFrontMatterInfo === "function") {
    const info = obsidian.getFrontMatterInfo(text);
    if (!info || !info.exists) return null;
    end = info.contentStart;
    yaml = info.frontmatter;
  } else {
    const m = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!m) return null;
    end = m[0].length;
    yaml = m[1] || "";
  }
  return { raw: text.slice(0, end), yaml, body: text.slice(end) };
}
// Propriétés d'un en-tête. Erreur si le YAML est invalide ou contient une valeur que le JSON ne garde pas.
function parseHeader(yaml) {
  const v = String(yaml).trim() ? obsidian.parseYaml(yaml) : {};
  if (v === null || v === undefined) return {};
  if (!isPlainObject(v)) throw new Error("l'en-tête n'est pas une liste de propriétés");
  if (!jsonSafe(v)) throw new Error("une valeur ne peut pas être écrite en JSON");
  return v;
}

// Remplace dans les liens [[...]] d'une valeur la cible oldPath par newPath (fichier ou dossier renommé).
// stale(lien) dit si un lien court, par exemple [[Camille]], ne mène plus à rien depuis le changement.
function renameInValue(v, oldPath, newPath, folder, stale) {
  if (typeof v === "string") {
    const bare = (p) => p.replace(/\.md$/i, "");
    const oldName = labelOf(oldPath);
    const newName = labelOf(newPath);
    return v.replace(/(!?\[\[)([^\]|#^]+)([#^][^\]|]*)?(\|[^\]]*)?\]\]/g, (all, open, link, sub, alias) => {
      const lp = link.trim();
      const target = (p) => `${open}${p}${sub || ""}${alias && alias.slice(1).trim() === oldName ? `|${newName}` : alias || ""}]]`;
      if (folder) return lp.startsWith(`${oldPath}/`) ? `${open}${newPath}${lp.slice(oldPath.length)}${sub || ""}${alias || ""}]]` : all;
      if (lp === oldPath) return target(newPath);
      if (lp === bare(oldPath)) return target(bare(newPath));
      if (`/${bare(oldPath)}`.endsWith(`/${bare(lp)}`) && stale(lp)) return `${open}${bare(newPath)}${sub || ""}${alias || `|${newName}`}]]`;
      return all;
    });
  }
  if (Array.isArray(v)) return v.map((x) => renameInValue(x, oldPath, newPath, folder, stale));
  if (isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = renameInValue(v[k], oldPath, newPath, folder, stale);
    return out;
  }
  return v;
}

function sortKeys(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort(comparePaths)) out[k] = obj[k];
  return out;
}

// Tags écrits dans les propriétés « tags » ou « tag » (liste, ou texte séparé par des virgules ou des espaces).
function tagsInProps(props) {
  const out = [];
  for (const key of ["tags", "tag"]) {
    const v = (props || {})[key];
    const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : [];
    for (const t of list) if (typeof t === "string" && t.trim()) out.push(t.trim());
  }
  return out;
}

// Lit « Métadonnées des fichiers.json » (dans « Ressources » de préférence, sinon le plus proche de la racine).
async function readFileMeta(app) {
  const candidates = app.vault.getFiles().filter((f) => f.name === META_NAME);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => isDefaultMeta(b.path) - isDefaultMeta(a.path) || a.path.split("/").length - b.path.split("/").length || comparePaths(a.path, b.path));
  const file = candidates[0];
  try {
    const text = await app.vault.cachedRead(file);
    const data = text.trim() ? JSON.parse(text) : {};
    return Object.assign({ path: file.path, error: null }, splitMeta(app, data));
  } catch (err) {
    return { path: file.path, entries: {}, folders: {}, archives: {}, notesInJson: false, excluded: DEFAULT_EXCLUDED.slice(), error: err && err.message ? err.message : String(err) };
  }
}

// Données lues dans Obsidian, communes à toutes les notes et toutes les Bases.
function createEnv(app, options) {
  const opts = options || {};
  const indexPath = opts.indexPath || INDEX_PATH;
  const isOwn = (p) => p === indexPath || p === JSON_PATH;
  const mc = app.metadataCache;
  const resolvedLinks = {};
  const unresolvedLinks = {};
  for (const [src, targets] of Object.entries(mc.resolvedLinks || {})) {
    if (isOwn(src)) continue;
    resolvedLinks[src] = {};
    for (const [dst, n] of Object.entries(targets || {})) if (!isOwn(dst)) resolvedLinks[src][dst] = n;
  }
  for (const [src, targets] of Object.entries(mc.unresolvedLinks || {})) {
    if (isOwn(src)) continue;
    unresolvedLinks[src] = Object.assign({}, targets);
  }
  // Propriétés des notes, des autres fichiers et des dossiers, lues dans « Métadonnées des fichiers.json ».
  // Leurs liens [[...]] deviennent des liens sortants du fichier ou du dossier, donc des rétroliens de la cible.
  const metaProps = new Map();
  const noteProps = new Map();
  const folderProps = new Map();
  const fileMeta = opts.fileMeta && opts.fileMeta.entries ? opts.fileMeta.entries : {};
  const folderMeta = opts.fileMeta && opts.fileMeta.folders ? opts.fileMeta.folders : {};
  const described = [];
  for (const [path, props] of Object.entries(fileMeta)) {
    if (!path || isOwn(path) || !isPlainObject(props)) continue;
    if (isNotePath(path)) {
      // La fiche d'une note supprimée ne compte plus, comme son en-tête aurait disparu avec elle.
      if (!(app.vault.getAbstractFileByPath(path) instanceof obsidian.TFile)) continue;
      noteProps.set(path, cleanFrontmatter(props));
    } else metaProps.set(path, cleanFrontmatter(props));
    described.push([path, props]);
  }
  // Seulement les dossiers qui existent encore dans le coffre.
  for (const [path, props] of Object.entries(folderMeta)) {
    if (!isFolder(app, path) || !isPlainObject(props)) continue;
    folderProps.set(path, cleanFrontmatter(props));
    described.push([path, props]);
  }
  for (const [path, props] of described) {
    for (const linkpath of linksInValue(props)) {
      const dest = mc.getFirstLinkpathDest(linkpath, path);
      if (dest && !isOwn(dest.path)) {
        if (!resolvedLinks[path]) resolvedLinks[path] = {};
        resolvedLinks[path][dest.path] = (resolvedLinks[path][dest.path] || 0) + 1;
      } else if (!dest) {
        if (!unresolvedLinks[path]) unresolvedLinks[path] = {};
        unresolvedLinks[path][linkpath] = (unresolvedLinks[path][linkpath] || 0) + 1;
      }
    }
  }
  const backlinks = new Map();
  for (const [src, targets] of Object.entries(resolvedLinks)) {
    for (const dst of Object.keys(targets)) {
      if (dst === src) continue;
      if (!backlinks.has(dst)) backlinks.set(dst, []);
      backlinks.get(dst).push(src);
    }
  }
  for (const list of backlinks.values()) list.sort(comparePaths);

  const files = app.vault.getFiles().filter((f) => !isOwn(f.path));
  const byPath = new Map(files.map((f) => [f.path, f]));
  const parsed = new Map();
  const propsCache = new Map();
  const tagsCache = new Map();

  const env = {
    now: opts.now || new Date(),
    indexPath,
    resolvedLinks,
    unresolvedLinks,
    backlinks,
    files,
    folderProps,
    fileAt: (p) => byPath.get(p) || null,
    parse(src) {
      const key = String(src);
      if (!parsed.has(key)) {
        try {
          parsed.set(key, parseExpression(key));
        } catch (err) {
          parsed.set(key, err);
        }
      }
      const v = parsed.get(key);
      if (v instanceof Error) throw v;
      return v;
    },
    cacheOf: (file) => (file.extension === "md" ? mc.getFileCache(file) || null : null),
    propsOf(file) {
      if (!propsCache.has(file.path)) {
        if (file.extension !== "md") {
          propsCache.set(file.path, metaProps.get(file.path) || {});
        } else {
          const cache = env.cacheOf(file);
          propsCache.set(file.path, mergeProps(noteProps.get(file.path), cleanFrontmatter(cache && cache.frontmatter)));
        }
      }
      return propsCache.get(file.path);
    },
    tagsOf(file) {
      if (!tagsCache.has(file.path)) {
        const cache = env.cacheOf(file);
        let tags = cache ? obsidian.getAllTags(cache) || [] : [];
        if (noteProps.has(file.path)) tags = tags.concat(tagsInProps(noteProps.get(file.path)));
        tags = Array.from(new Set(tags.map((t) => (t.startsWith("#") ? t : `#${t}`)))).sort(comparePaths);
        tagsCache.set(file.path, tags);
      }
      return tagsCache.get(file.path);
    },
    resolvePath(linkpath, sourcePath) {
      const dest = mc.getFirstLinkpathDest(linkpath, sourcePath || "");
      return dest ? dest.path : null;
    },
    makeLink(linkpath, sourcePath) {
      return new LinkRef(env.resolvePath(linkpath, sourcePath), linkpath);
    },
    linksOf(file) {
      const links = Object.keys(resolvedLinks[file.path] || {}).map((p) => new LinkRef(p, p));
      for (const raw of Object.keys(unresolvedLinks[file.path] || {})) links.push(new LinkRef(null, raw));
      return links;
    },
    embedsOf(file) {
      const cache = env.cacheOf(file);
      return ((cache && cache.embeds) || []).map((e) => env.makeLink(e.link.split("#")[0], file.path));
    },
    equals(a, b, sourcePath) {
      if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
      if (a === null || a === undefined || b === null || b === undefined) return false;
      const pathOf = (v) => (v instanceof FileRef ? v.file.path : v instanceof LinkRef ? v.path || v.raw : null);
      if (a instanceof FileRef || a instanceof LinkRef || b instanceof FileRef || b instanceof LinkRef) {
        const pa = pathOf(a) || env.resolvePath(stripBrackets(String(a)), sourcePath) || stripBrackets(String(a));
        const pb = pathOf(b) || env.resolvePath(stripBrackets(String(b)), sourcePath) || stripBrackets(String(b));
        return pa === pb;
      }
      if (a instanceof Date || b instanceof Date) return compare(a, b) === 0;
      if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => env.equals(x, b[i], sourcePath));
      if (isPlainObject(a) && isPlainObject(b)) return JSON.stringify(a) === JSON.stringify(b);
      return a === b;
    }
  };
  return env;
}

// Texte de la note sans ses propriétés, sans les blocs de code vides (« sommaire ») ni les commentaires.
function bodyOf(text, cache) {
  let body = String(text || "");
  const pos = cache && cache.frontmatterPosition;
  if (pos && pos.end && typeof pos.end.offset === "number") body = body.slice(pos.end.offset);
  else body = body.replace(/^---\r?\n[\s\S]*?\r?\n---[^\n]*\r?\n?/, "");
  return body
    .replace(/^(```|~~~)[^\n]*\r?\n\s*\1[^\n]*$/gm, "")
    .replace(/%%[\s\S]*?%%/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}

// Résumé d'une ligne : propriété « resume » si elle est remplie, sinon première vraie ligne du texte.
const SUMMARY_MAX = 160;
function oneLine(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : s;
}
function summaryOf(props, body) {
  const p = props || {};
  const own = propText(p.resume !== undefined ? p.resume : p["résumé"]);
  if (own.trim()) return { text: oneLine(own), source: "propriete" };
  let inCode = false;
  for (const raw of String(body || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !line || /^(-{3,}|\*{3,}|_{3,})$/.test(line) || /^\|?[\s:-]+\|[\s|:-]*$/.test(line)) continue;
    const clean = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*(\[![^\]]*\][+-]?\s*)?/, "")
      .replace(/^([-*+]|\d+[.)])\s+(\[.\]\s+)?/, "")
      .replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (m, t, a) => a || t.split("/").pop())
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_`=]{1,3}/g, "")
      .trim();
    if (clean) return { text: oneLine(clean), source: "texte" };
  }
  return { text: "", source: null };
}

// Propriétés dont la valeur n'est pas vide.
function filledProps(props) {
  return Object.keys(props || {}).filter((k) => !isEmptyValue(props[k])).sort(comparePaths);
}

async function collectNotes(app, env) {
  const notes = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (file.path === env.indexPath || file.path === JSON_PATH) continue;
    const resolved = Object.keys(env.resolvedLinks[file.path] || {}).filter((p) => p !== file.path).sort(comparePaths);
    const missing = Object.keys(env.unresolvedLinks[file.path] || {}).sort(comparePaths);
    let body = "";
    try {
      body = bodyOf(await app.vault.cachedRead(file), env.cacheOf(file));
    } catch (err) {
      body = "";
    }
    const properties = env.propsOf(file);
    const summary = summaryOf(properties, body);
    notes.push({
      path: file.path,
      title: file.basename,
      properties,
      filled: filledProps(properties),
      size: file.stat ? file.stat.size : null,
      bodyLength: body.length,
      empty: body.length === 0,
      summary: summary.text,
      summarySource: summary.source,
      tags: env.tagsOf(file),
      links: resolved,
      missingLinks: missing,
      backlinks: env.backlinks.get(file.path) || [],
      ctime: file.stat ? file.stat.ctime : null,
      mtime: file.stat ? file.stat.mtime : null
    });
  }
  notes.sort((a, b) => comparePaths(a.path, b.path));
  return notes;
}

// Évalue une Base déjà lue : filtres de la Base, puis de chaque vue (combinés avec ET).
function evaluateBase(config, env) {
  const formulas = (config && config.formulas) || {};
  const globalFilter = config ? config.filters : undefined;
  const views = config && Array.isArray(config.views) && config.views.length > 0 ? config.views : [{ name: null, type: null, filters: undefined }];
  const result = { filters: filterToText(globalFilter), views: [], unsupported: null };
  try {
    checkFilterTree(globalFilter, env);
    for (const view of views) checkFilterTree(view && view.filters, env);
  } catch (err) {
    if (err instanceof UnsupportedError || err instanceof EvalError) {
      result.unsupported = err.message;
      return result;
    }
    throw err;
  }
  for (const view of views) {
    const viewFilter = view ? view.filters : undefined;
    const out = { name: view && view.name ? String(view.name) : null, type: view && view.type ? String(view.type) : null, filters: filterToText(viewFilter), matches: [], unsupported: null };
    try {
      for (const file of env.files) {
        const ev = new Evaluator(env, file, formulas);
        if (evalFilterTree(globalFilter, ev) && evalFilterTree(viewFilter, ev)) out.matches.push(file.path);
      }
      out.matches.sort(comparePaths);
    } catch (err) {
      if (!(err instanceof UnsupportedError)) throw err;
      out.unsupported = err.message;
      out.matches = [];
    }
    result.views.push(out);
  }
  return result;
}

async function collectBases(app, env) {
  const bases = [];
  for (const file of env.files) {
    if (file.extension !== "base") continue;
    const base = { path: file.path, name: file.basename, error: null, filters: "", views: [], unsupported: null, ctime: file.stat ? file.stat.ctime : null, mtime: file.stat ? file.stat.mtime : null };
    try {
      const text = await app.vault.cachedRead(file);
      const config = text.trim() ? obsidian.parseYaml(text) : {};
      Object.assign(base, evaluateBase(config || {}, env));
    } catch (err) {
      base.error = err && err.message ? err.message : String(err);
    }
    bases.push(base);
  }
  bases.sort((a, b) => comparePaths(a.path, b.path));
  return bases;
}

async function buildIndexData(app, options) {
  const fileMeta = await readFileMeta(app);
  const env = createEnv(app, Object.assign({}, options, { fileMeta }));
  const otherFiles = env.files
    .filter((f) => f.extension !== "md" && f.extension !== "base")
    .map((f) => ({
      path: f.path,
      name: f.basename,
      extension: f.extension,
      properties: env.propsOf(f),
      links: Object.keys(env.resolvedLinks[f.path] || {}).filter((p) => p !== f.path).sort(comparePaths),
      missingLinks: Object.keys(env.unresolvedLinks[f.path] || {}).sort(comparePaths),
      backlinks: env.backlinks.get(f.path) || [],
      ctime: f.stat ? f.stat.ctime : null,
      mtime: f.stat ? f.stat.mtime : null
    }))
    .sort((a, b) => comparePaths(a.path, b.path));
  const bases = await collectBases(app, env);
  for (const b of bases) {
    const f = env.fileAt(b.path);
    b.backlinks = env.backlinks.get(b.path) || [];
    b.properties = f ? env.propsOf(f) : {};
    b.links = Object.keys(env.resolvedLinks[b.path] || {}).filter((p) => p !== b.path).sort(comparePaths);
    b.missingLinks = Object.keys(env.unresolvedLinks[b.path] || {}).sort(comparePaths);
  }
  // Tous les dossiers du coffre, avec leurs propriétés et leurs liens s'ils sont décrits dans « Métadonnées des fichiers.json ».
  const folders = app.vault
    .getAllLoadedFiles()
    .filter(describableFolder)
    .map(({ path, name }) => ({
      path,
      name,
      properties: env.folderProps.get(path) || {},
      links: Object.keys(env.resolvedLinks[path] || {}).filter((p) => p !== path).sort(comparePaths),
      missingLinks: Object.keys(env.unresolvedLinks[path] || {}).sort(comparePaths)
    }))
    .sort((a, b) => comparePaths(a.path, b.path));
  return { notes: await collectNotes(app, env), bases, otherFiles, folders, fileCount: env.files.length, fileMeta };
}

// ---------------------------------------------------------------------------
// Index JSON (lu par Claude dans Google Drive)
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, "0");
}
function formatDate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// Date d'un fichier (millisecondes) au format « AAAA-MM-JJ HH:MM », triable comme du texte.
function stamp(ms) {
  return typeof ms === "number" && ms > 0 ? formatDate(new Date(ms)) : "";
}

const FORMATS = {
  gdoc: "Google Doc", gsheet: "Google Sheet", gslides: "Google Slides", gform: "Google Form", gdraw: "Google Drawing",
  pdf: "PDF", png: "Image", jpg: "Image", jpeg: "Image", gif: "Image", webp: "Image", svg: "Image", heic: "Image",
  canvas: "Canvas", url: "Lien web", webloc: "Lien web", mp4: "Vidéo", mov: "Vidéo", webm: "Vidéo", mp3: "Audio", m4a: "Audio", wav: "Audio", json: "JSON"
};
function formatOf(ext) {
  const e = String(ext || "").toLowerCase();
  return FORMATS[e] || e.toUpperCase();
}

function plainValue(v) {
  try {
    const s = JSON.stringify(v, (k, x) => (x instanceof Date ? x.toISOString() : x));
    return s === undefined ? null : JSON.parse(s);
  } catch (err) {
    return String(v);
  }
}

function buildJson(data, now) {
  const missing = new Map();
  for (const n of data.notes.concat(data.otherFiles, data.bases || [], data.folders || [])) {
    for (const l of n.missingLinks || []) {
      if (!missing.has(l)) missing.set(l, []);
      missing.get(l).push(n.path);
    }
  }
  for (const list of missing.values()) list.sort(comparePaths);
  const props = (p) => {
    const out = {};
    for (const k of Object.keys(p || {})) out[k] = plainValue(p[k]);
    return out;
  };
  const meta = data.fileMeta;
  const out = {
    description:
      "Index du coffre Obsidian de Nathan, généré automatiquement par le module « Index du coffre ». Chemins depuis la racine du coffre. cree et modifie = dates de création et de dernière modification du fichier (AAAA-MM-JJ HH:MM, heure locale). Liens sortants et rétroliens résolus par Obsidian. Les propriétés des notes, des autres fichiers (PDF, images…), des Bases et des dossiers viennent de « Métadonnées des fichiers.json » (pour une note, aussi de son en-tête s'il existe encore) : leurs liens [[...]] comptent comme liens sortants du fichier ou du dossier et rétroliens de la note visée. Si metadonnees_fichiers.proprietes_des_notes vaut « json », les propriétés d'une note se lisent ici ou dans « Métadonnées des fichiers.json », et ne doivent plus être écrites en tête de la note. La liste dossiers contient tous les dossiers du coffre. Leurs propriétés sont les mêmes que celles des fichiers (par exemple état = Archivé pour un projet archivé) et valent pour le dossier et tout son contenu. état = Archivé sur une note, un fichier ou un dossier veut dire qu'il est masqué dans l'explorateur et le graphe d'Obsidian : il n'est ni déplacé ni supprimé. Pour une vue de Base, tous_les_fichiers = true signifie qu'elle n'a aucun filtre et contient tous les fichiers du coffre. Pour chaque note : taille = poids du fichier en octets, taille_texte = nombre de caractères du texte hors propriétés et hors blocs de code vides, vide = true si ce texte est vide (la liste est aussi dans notes_vides), proprietes_remplies = noms des propriétés qui ont une valeur, resume = une ligne tirée de la propriété resume (resume_source = propriete) ou du début du texte (resume_source = texte).",
    mis_a_jour: formatDate(now)
  };
  if (meta) out.metadonnees_fichiers = meta.error ? { chemin: meta.path, erreur: meta.error } : {
    chemin: meta.path,
    proprietes_des_notes: meta.notesInJson ? NOTES_JSON : "en-tête des notes",
    notes_decrites: Object.keys(meta.entries || {}).filter(isNotePath).length,
    fichiers_decrits: Object.keys(meta.entries || {}).filter((p) => !isNotePath(p)).length,
    dossiers_decrits: Object.keys(meta.folders || {}).length
  };
  const folders = data.folders || [];
  return Object.assign(out, {
    totaux: { notes: data.notes.length, notes_vides: data.notes.filter((n) => n.empty).length, autres_fichiers: data.otherFiles.length, bases: data.bases.length, dossiers: folders.length, dossiers_decrits: folders.filter((f) => Object.keys(f.properties).length > 0).length },
    notes_vides: data.notes.filter((n) => n.empty).map((n) => n.path),
    notes: data.notes.map((n) => ({
      chemin: n.path,
      titre: n.title,
      dossier: folderOf(n.path),
      taille: n.size,
      taille_texte: n.bodyLength,
      vide: n.empty,
      resume: n.summary,
      resume_source: n.summarySource,
      proprietes_remplies: n.filled,
      proprietes: props(n.properties),
      tags: n.tags,
      liens_sortants: n.links,
      liens_absents: n.missingLinks,
      retroliens: n.backlinks,
      cree: stamp(n.ctime),
      modifie: stamp(n.mtime)
    })),
    autres_fichiers: data.otherFiles.map((f) => {
      const entry = { chemin: f.path, nom: f.name, dossier: folderOf(f.path), format: formatOf(f.extension) };
      // Propriétés et liens sortants seulement pour les fichiers décrits, pour garder l'index léger.
      if (Object.keys(f.properties || {}).length > 0) {
        entry.proprietes = props(f.properties);
        entry.liens_sortants = f.links || [];
        entry.liens_absents = f.missingLinks || [];
      }
      return Object.assign(entry, { retroliens: f.backlinks, cree: stamp(f.ctime), modifie: stamp(f.mtime) });
    }),
    dossiers: folders.map((f) => ({
      chemin: f.path,
      nom: f.name,
      dossier: folderOf(f.path),
      proprietes: props(f.properties),
      liens_sortants: f.links || [],
      liens_absents: f.missingLinks || []
    })),
    liens_absents: [...missing.entries()].sort((a, b) => comparePaths(a[0], b[0])).map(([lien, cite]) => ({ lien, cite_dans: cite })),
    bases: data.bases.map((b) => {
      const base = { chemin: b.path, nom: b.name, dossier: folderOf(b.path), filtres: b.filters || "" };
      // Propriétés et liens sortants seulement pour les Bases décrites, comme pour les autres fichiers.
      if (Object.keys(b.properties || {}).length > 0) {
        base.proprietes = props(b.properties);
        base.liens_sortants = b.links || [];
        base.liens_absents = b.missingLinks || [];
      }
      Object.assign(base, { retroliens: b.backlinks || [], cree: stamp(b.ctime), modifie: stamp(b.mtime) });
      if (b.error) return Object.assign(base, { erreur: b.error, vues: [] });
      if (b.unsupported) return Object.assign(base, { non_calcule: b.unsupported, vues: [] });
      base.vues = b.views.map((v) => {
        const vue = { nom: v.name || "", affichage: v.type || "", filtres: v.filters || "" };
        if (v.unsupported) return Object.assign(vue, { non_calcule: v.unsupported });
        const all = !b.filters && !v.filters;
        vue.tous_les_fichiers = all;
        vue.nombre = v.matches.length;
        if (!all) vue.fichiers = v.matches;
        return vue;
      });
      return base;
    })
  });
}

function jsonText(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}
function withoutDate(text) {
  try {
    const o = JSON.parse(text);
    delete o.mis_a_jour;
    return JSON.stringify(o);
  } catch (err) {
    return String(text);
  }
}

// ---------------------------------------------------------------------------
// Affichage en tableaux dans « Index du coffre.md »
// ---------------------------------------------------------------------------

const BLOCK = "index-coffre";
const VIEWER_CONTENT = `---\ncssclasses:\n  - index-coffre-page\n---\n\n\`\`\`${BLOCK}\n\`\`\`\n`;
const VIEW_TYPES = { table: "Table", cards: "Cartes", list: "Liste", kanban: "Kanban", map: "Carte" };

function labelOf(path) {
  const name = String(path).split("/").pop();
  return name.replace(/\.md$/i, "");
}
function folderLabel(f) {
  return f ? f : "Racine";
}
function propText(v) {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(propText).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// Propriétés des pages (modèle « Ressource »), affichées en colonnes pour les notes comme pour les fichiers décrits.
const PAGE_PROPS = [
  { prop: "créé", label: "Créé le" },
  { prop: "format", label: "Format" },
  { prop: "sujet", label: "Sujet" },
  { prop: "méthode", label: "Méthode" },
  { prop: "aréa", label: "Aréa" },
  { prop: "casquette", label: "Casquette" },
  { prop: "personnes", label: "Personnes" }
];
// « [[2 Domaines/Personne/Camille|Camille]] » → « Camille ».
function propCell(v) {
  return propText(v).replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (m, target, alias) => alias || target.split("/").pop().replace(/\.md$/i, ""));
}
// Statut d'une page : propriété « statut », « status » ou « état » (par exemple « Archivé » pour un projet).
function statutOf(p) {
  const v = p.statut !== undefined ? p.statut : p.status !== undefined ? p.status : p["état"];
  return propText(v);
}
function withPageProps(row, p) {
  row.props = p || {};
  for (const c of PAGE_PROPS) row[`p:${c.prop}`] = propCell(row.props[c.prop]);
  return row;
}

// Une ligne du tableau unique : note, fichier, Base ou lien absent.
function buildRows(d) {
  const rows = [];
  for (const n of d.notes || []) {
    const p = n.proprietes || {};
    rows.push(withPageProps({
      chemin: n.chemin, nom: labelOf(n.chemin), type: "Note", dossier: n.dossier || "",
      statut: statutOf(p), tags: (n.tags || []).join(", "),
      resume: n.vide ? `Note vide${n.resume ? ` · ${n.resume}` : ""}` : n.resume !== undefined ? n.resume : propText(p.resume !== undefined ? p.resume : p["résumé"]),
      resumeSource: n.resume_source || "", remplies: (n.proprietes_remplies || []).join(", "),
      taille: typeof n.taille === "number" ? n.taille : null, texte: typeof n.taille_texte === "number" ? n.taille_texte : null,
      liens: n.liens_sortants || [], absents: n.liens_absents || [], retroliens: n.retroliens || [], lien: true,
      cree: n.cree || "", modifie: n.modifie || ""
    }, p));
  }
  for (const f of d.autres_fichiers || []) {
    const p = f.proprietes || {};
    const tags = propText(p.tags);
    rows.push(withPageProps({ chemin: f.chemin, nom: labelOf(f.chemin), type: f.format || "Fichier", dossier: f.dossier || "", statut: statutOf(p), tags, resume: propText(p.resume !== undefined ? p.resume : p["résumé"]), remplies: Object.keys(p).join(", "), taille: typeof f.taille === "number" ? f.taille : null, texte: null, liens: f.liens_sortants || [], absents: f.liens_absents || [], retroliens: f.retroliens || [], lien: true, cree: f.cree || "", modifie: f.modifie || "" }, p));
  }
  for (const b of d.bases || []) {
    let resume;
    if (b.erreur) resume = `Base illisible : ${b.erreur}`;
    else if (b.non_calcule) resume = `Non calculée : ${b.non_calcule}`;
    else resume = (b.vues || []).map((v) => {
      const n = v.non_calcule ? "non calculé" : v.tous_les_fichiers ? `tous les fichiers (${v.nombre})` : `${v.nombre} fichiers`;
      return `${v.nom || "Vue"} (${VIEW_TYPES[v.affichage] || v.affichage || "?"}) : ${n}`;
    }).join(" · ");
    if (b.filtres) resume = `Filtres : ${b.filtres} · ${resume}`;
    const bp = b.proprietes || {};
    const own = propText(bp.resume !== undefined ? bp.resume : bp["résumé"]);
    if (own.trim()) resume = `${own} · ${resume}`;
    rows.push(withPageProps({ chemin: b.chemin, nom: b.nom, type: "Base", dossier: folderOf(b.chemin), statut: statutOf(bp), tags: propText(bp.tags), resume, remplies: Object.keys(bp).filter((k) => !isEmptyValue(bp[k])).join(", "), taille: typeof b.taille === "number" ? b.taille : null, texte: null, liens: b.liens_sortants || [], absents: b.liens_absents || [], retroliens: b.retroliens || [], lien: true, cree: b.cree || "", modifie: b.modifie || "" }, bp));
  }
  // Dossiers décrits seulement : leur « note d'état » (propriétés tenues par le module, sans vrai fichier).
  for (const f of d.dossiers || []) {
    const p = f.proprietes || {};
    if (!Object.keys(p).length) continue;
    rows.push(withPageProps({ chemin: f.chemin, nom: f.nom || labelOf(f.chemin), type: "Dossier", dossier: f.dossier || "", statut: statutOf(p), tags: propText(p.tags), resume: propText(p.resume !== undefined ? p.resume : p["résumé"]), remplies: Object.keys(p).filter((k) => !isEmptyValue(p[k])).join(", "), taille: null, texte: null, liens: f.liens_sortants || [], absents: f.liens_absents || [], retroliens: [], lien: false, estDossier: true, cree: "", modifie: "" }, p));
  }
  for (const m of d.liens_absents || []) {
    rows.push({ chemin: null, nom: m.lien, type: "Lien absent", dossier: "", statut: "", tags: "", resume: "Page citée mais pas encore créée", remplies: "", taille: null, texte: null, liens: [], absents: [], retroliens: m.cite_dans || [], lien: false, cree: "", modifie: "" });
  }
  return rows;
}

const COLUMNS = [
  { key: "nom", label: "Nom" },
  { key: "type", label: "Type" },
  { key: "dossier", label: "Dossier" },
  { key: "statut", label: "Statut" },
  { key: "tags", label: "Tags" },
  { key: "resume", label: "Résumé" },
  { key: "remplies", label: "Propriétés remplies" },
  ...PAGE_PROPS.map((c) => ({ key: `p:${c.prop}`, label: c.label, prop: true })),
  { key: "liens", label: "Liens sortants" },
  { key: "absents", label: "Liens absents" },
  { key: "retroliens", label: "Rétroliens" },
  { key: "taille", label: "Taille", num: true },
  { key: "texte", label: "Texte (caractères)", num: true },
  { key: "modifie", label: "Modifié", date: true },
  { key: "cree", label: "Créé", date: true }
];
const DATE_KEYS = ["modifie", "cree"];
const NUM_KEYS = ["taille", "texte"];
// 512 → « 512 octets », 2300 → « 2,2 Ko », 3 400 000 → « 3,2 Mo ».
function sizeLabel(n) {
  if (typeof n !== "number") return "";
  if (n < 1024) return `${n} octet${n > 1 ? "s" : ""}`;
  const ko = n / 1024;
  if (ko < 1024) return `${ko.toFixed(1).replace(".", ",")} Ko`;
  return `${(ko / 1024).toFixed(1).replace(".", ",")} Mo`;
}
function numLabel(n) {
  return typeof n === "number" ? n.toLocaleString("fr-FR") : "";
}
const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
// « 2026-11-30 10:41 » → « 30 nov. 2026 » (avec l'heure si demandé).
function dateLabel(text, withTime) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}:\d{2}))?/.exec(String(text || ""));
  if (!m) return "";
  const day = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
  return withTime && m[4] ? `${day} à ${m[4].replace(":", " h ")}` : day;
}

function sortValue(row, key) {
  const v = row[key];
  // Sans date : toujours en fin de liste, quel que soit le sens.
  if (DATE_KEYS.includes(key)) return v || null;
  if (NUM_KEYS.includes(key)) return typeof v === "number" ? v : null;
  if (Array.isArray(v)) return v.length;
  if (key === "dossier") return folderLabel(v).toLowerCase();
  return String(v || "").toLowerCase();
}

const TYPE_ICONS = {
  "Note": "file-text", "Base": "database", "Canvas": "layout-dashboard", "Google Doc": "file-type", "Google Sheet": "table",
  "Google Slides": "presentation", "Google Form": "list-checks", "Google Drawing": "pencil", "PDF": "file", "Image": "image",
  "Vidéo": "film", "Audio": "music", "Lien web": "link", "Lien absent": "file-question", "Dossier": "folder"
};
const GROUPS = [
  { key: "", label: "Aucun" },
  { key: "type", label: "Type" },
  { key: "dossier", label: "Dossier" },
  { key: "statut", label: "Statut" }
];
const DEFAULT_STATE = { search: "", types: [], dossier: "", statut: "", sortKey: "dossier", sortDir: 1, groupKey: "", open: null, collapsed: [], viewType: "tableau", cardSize: "moyenne", lignesFines: false, masques: [] };
const DEVICE = obsidian.Platform && obsidian.Platform.isMobile ? "mobile" : "ordinateur";
const VIEWS = [
  { key: "tableau", label: "Tableau", icon: "table" },
  { key: "liste", label: "Liste", icon: "list" },
  { key: "galerie", label: "Galerie", icon: "layout-grid" }
];
const CARD_SIZES = [
  { key: "petite", label: "Petites cartes" },
  { key: "moyenne", label: "Cartes moyennes" },
  { key: "grande", label: "Grandes cartes" }
];

function topFolder(r) {
  if (!r.chemin) return "";
  return r.dossier ? r.dossier.split("/")[0] : "Racine";
}
function groupValue(r, key) {
  if (key === "dossier") return topFolder(r) || "Sans dossier";
  if (key === "statut") return r.statut || "Sans statut";
  if (key === "type") return r.type;
  return "";
}
function fmText(v) {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(fmText).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}
// Valeur saisie → valeur de propriété, en gardant la forme d'origine (liste, nombre, booléen).
function parseInput(text, previous) {
  const t = String(text).trim();
  if (Array.isArray(previous)) return t ? t.split(",").map((x) => x.trim()).filter(Boolean) : [];
  if (typeof previous === "number" && t !== "" && !isNaN(Number(t))) return Number(t);
  if (typeof previous === "boolean") return /^(true|vrai|oui|1)$/i.test(t);
  return t;
}

class IndexRender extends obsidian.MarkdownRenderChild {
  constructor(el, plugin, sourcePath) {
    super(el);
    this.plugin = plugin;
    this.sourcePath = sourcePath;
    if (!plugin.viewState) plugin.viewState = Object.assign({}, DEFAULT_STATE);
    plugin.viewState = Object.assign({}, DEFAULT_STATE, plugin.viewState);
    // « Filtrer par » et « Grouper par » ont été retirés : aucun filtre ni groupe ancien ne reste actif.
    Object.assign(plugin.viewState, { types: [], dossier: "", statut: "", groupKey: "", collapsed: [] });
    if (!Array.isArray(plugin.selection)) plugin.selection = [];
    this.state = plugin.viewState;
    this.rows = [];
  }
  onload() {
    const vault = this.plugin.app.vault;
    const onChange = (f) => {
      if (f && f.path === JSON_PATH) this.load();
    };
    this.registerEvent(vault.on("modify", onChange));
    this.registerEvent(vault.on("create", onChange));
    this.load();
  }
  get app() {
    return this.plugin.app;
  }
  link(parent, path, text) {
    const a = parent.createEl("a", { cls: "internal-link", text: text || labelOf(path), href: path });
    a.setAttr("data-href", path);
    a.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      // Un dossier n'a pas de page : on montre sa note d'état dans le panneau des propriétés.
      if (isFolder(this.app, path)) this.plugin.revealMetaPanel(true, this.app.vault.getAbstractFileByPath(path));
      else this.app.workspace.openLinkText(path, this.sourcePath, obsidian.Keymap.isModEvent(e));
    });
    return a;
  }
  links(parent, paths) {
    (paths || []).forEach((p, i) => {
      if (i > 0) parent.appendText(", ");
      this.link(parent, p);
    });
  }
  icon(parent, name, cls) {
    const span = parent.createSpan({ cls: cls || "index-coffre-icon" });
    try {
      obsidian.setIcon(span, name);
    } catch (err) {}
    return span;
  }
  async load() {
    const el = this.containerEl;
    const file = this.app.vault.getAbstractFileByPath(JSON_PATH);
    el.addClass("index-coffre");
    if (!(file instanceof obsidian.TFile)) {
      el.empty();
      el.createEl("p", { text: `« ${JSON_PATH} » n'existe pas encore. Lance la commande « Mettre à jour l'index maintenant ».` });
      return;
    }
    try {
      this.data = JSON.parse(await this.app.vault.read(file));
    } catch (err) {
      el.empty();
      el.createEl("p", { text: `Impossible de lire « ${JSON_PATH} » : ${err && err.message ? err.message : err}` });
      return;
    }
    this.rows = buildRows(this.data);
    this.plugin.selection = this.plugin.selection.filter((p) => this.app.vault.getAbstractFileByPath(p));
    // Ne pas reconstruire pendant une saisie dans le panneau de propriétés.
    if (el.contains(document.activeElement) && document.activeElement.closest(".index-coffre-detail")) {
      this.pending = true;
      return;
    }
    this.renderAll();
  }
  filtered() {
    const s = this.state;
    const q = s.search.trim().toLowerCase();
    let rows = this.rows.filter((r) => {
      if (s.types.length && !s.types.includes(r.type)) return false;
      if (s.dossier && topFolder(r) !== s.dossier) return false;
      if (s.statut && r.statut !== s.statut) return false;
      if (q && ![r.nom, r.chemin || "", r.type, r.dossier, r.statut, r.tags, r.resume, r.remplies || "", ...(r.absents || []), ...PAGE_PROPS.map((c) => r[`p:${c.prop}`] || "")].join(" ").toLowerCase().includes(q)) return false;
      return true;
    });
    const k = s.sortKey;
    return rows.slice().sort((a, b) => {
      const va = sortValue(a, k);
      const vb = sortValue(b, k);
      if (va === null && vb !== null) return 1;
      if (vb === null && va !== null) return -1;
      if (va < vb) return -s.sortDir;
      if (va > vb) return s.sortDir;
      const na = a.nom.toLowerCase();
      const nb = b.nom.toLowerCase();
      return na < nb ? -1 : na > nb ? 1 : 0;
    });
  }
  menuAt(evt, build) {
    const menu = new obsidian.Menu();
    build(menu);
    menu.showAtMouseEvent(evt);
  }
  // Panneau « ⋯ » maison : contrairement au menu d'Obsidian, il reste ouvert quand on coche une propriété.
  toggleMorePanel(anchor) {
    if (this.morePanel) return this.closeMorePanel();
    const s = this.state;
    const doc = anchor.ownerDocument;
    const panel = doc.body.createDiv({ cls: "menu index-coffre-more-panel" });
    this.morePanel = panel;
    let propsOpen = false;
    const item = (parent, icon, label, onClick, checked) => {
      const it = parent.createDiv({ cls: "menu-item tappable" });
      const ic = it.createDiv({ cls: "menu-item-icon" });
      if (icon) this.icon(ic, icon, "");
      it.createDiv({ cls: "menu-item-title", text: label });
      const end = it.createDiv({ cls: "index-coffre-more-end" });
      if (checked !== undefined && checked) this.icon(end, "check", "");
      it.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick(it, end);
      });
      return { it, end };
    };
    const build = () => {
      panel.empty();
      const selecting = !!this.plugin.selecting;
      item(panel, "list-checks", selecting ? "Terminer la sélection" : "Sélectionner", () => {
        this.closeMorePanel();
        this.setSelecting(!selecting);
      });
      panel.createDiv({ cls: "menu-separator" });
      const head = item(panel, "eye", "Propriétés affichées", () => {
        propsOpen = !propsOpen;
        build();
      });
      head.end.empty();
      this.icon(head.end, propsOpen ? "chevron-down" : "chevron-right", "");
      if (propsOpen) {
        const sub = panel.createDiv({ cls: "index-coffre-more-sub" });
        COLUMNS.filter((c) => c.key !== "nom").forEach((c) => {
          item(sub, null, c.label, (it, end) => {
            const m = Array.isArray(s.masques) ? s.masques : [];
            s.masques = m.includes(c.key) ? m.filter((k) => k !== c.key) : m.concat(c.key);
            end.empty();
            if (this.shown(c.key)) this.icon(end, "check", "");
            this.plugin.saveViewState();
            this.renderTable();
          }, this.shown(c.key));
        });
      }
      if (s.viewType === "tableau") {
        panel.createDiv({ cls: "menu-separator" });
        item(panel, "align-justify", "Lignes fines", (it, end) => {
          s.lignesFines = !s.lignesFines;
          end.empty();
          if (s.lignesFines) this.icon(end, "check", "");
          this.plugin.saveViewState();
          this.renderTable();
        }, !!s.lignesFines);
      }
    };
    build();
    const r = anchor.getBoundingClientRect();
    const win = doc.defaultView || window;
    panel.style.top = `${r.bottom + 4}px`;
    panel.style.right = `${Math.max(8, win.innerWidth - r.right)}px`;
    const outside = (e) => {
      if (!panel.contains(e.target) && !anchor.contains(e.target)) this.closeMorePanel();
    };
    const esc = (e) => {
      if (e.key === "Escape") this.closeMorePanel();
    };
    doc.addEventListener("pointerdown", outside, true);
    doc.addEventListener("keydown", esc, true);
    this.morePanelOff = () => {
      doc.removeEventListener("pointerdown", outside, true);
      doc.removeEventListener("keydown", esc, true);
    };
    if (!this.morePanelHooked) {
      this.morePanelHooked = true;
      this.register(() => this.closeMorePanel());
    }
  }
  closeMorePanel() {
    if (this.morePanelOff) this.morePanelOff();
    this.morePanelOff = null;
    if (this.morePanel) this.morePanel.remove();
    this.morePanel = null;
  }
  toolButton(parent, icon, label, active, onClick) {
    const b = parent.createEl("button", { cls: `index-coffre-tool${active ? " is-active" : ""}` });
    this.icon(b, icon);
    b.createSpan({ text: label });
    b.addEventListener("click", onClick);
    return b;
  }
  renderAll() {
    const el = this.containerEl;
    const s = this.state;
    this.pending = false;
    this.plugin.saveViewState();
    el.empty();
    const t = this.data.totaux || {};
    el.createEl("p", { cls: "index-coffre-meta", text: `Mis à jour : ${this.data.mis_a_jour || "?"} · ${t.notes || 0} notes (dont ${t.notes_vides || 0} vides) · ${t.autres_fichiers || 0} autres fichiers · ${t.bases || 0} bases` });

    const bar = el.createDiv({ cls: "index-coffre-bar" });
    const sortCol = COLUMNS.find((c) => c.key === s.sortKey) || COLUMNS[0];
    const sortLabel = sortCol.date ? `date ${sortCol.key === "cree" ? "de création" : "de modification"}` : sortCol.label;

    const view = VIEWS.find((v) => v.key === s.viewType) || VIEWS[0];
    this.toolButton(bar, view.icon, view.key === "galerie" ? `Galerie · ${(CARD_SIZES.find((c) => c.key === s.cardSize) || CARD_SIZES[1]).label.toLowerCase()}` : view.label, false, (evt) => this.menuAt(evt, (menu) => {
      VIEWS.forEach((v) => menu.addItem((it) => it.setTitle(v.label).setIcon(v.icon).setChecked(s.viewType === v.key).onClick(() => {
        s.viewType = v.key;
        this.renderAll();
      })));
      if (s.viewType === "galerie") {
        menu.addSeparator();
        CARD_SIZES.forEach((c) => menu.addItem((it) => it.setTitle(c.label).setChecked(s.cardSize === c.key).onClick(() => {
          s.cardSize = c.key;
          this.renderAll();
        })));
      }
    }));
    bar.createDiv({ cls: "index-coffre-sep" });
    this.toolButton(bar, s.sortDir === 1 ? "arrow-up-narrow-wide" : "arrow-down-wide-narrow", `Trié par ${sortLabel}`, false, (evt) => this.menuAt(evt, (menu) => {
      COLUMNS.forEach((c, i) => {
        if (c.date && !COLUMNS[i - 1].date) menu.addSeparator();
        menu.addItem((it) => {
          it.setTitle(c.date ? `Date ${c.key === "cree" ? "de création" : "de modification"}` : c.label).setChecked(s.sortKey === c.key).onClick(() => {
            if (s.sortKey !== c.key) s.sortDir = c.date || c.num ? -1 : 1;
            s.sortKey = c.key;
            this.renderAll();
          });
          if (c.date) it.setIcon("calendar");
        });
      });
      menu.addSeparator();
      menu.addItem((it) => it.setTitle(sortCol.date ? "Plus ancien d'abord" : "Croissant").setIcon("arrow-up").setChecked(s.sortDir === 1).onClick(() => {
        s.sortDir = 1;
        this.renderAll();
      }));
      menu.addItem((it) => it.setTitle(sortCol.date ? "Plus récent d'abord" : "Décroissant").setIcon("arrow-down").setChecked(s.sortDir === -1).onClick(() => {
        s.sortDir = -1;
        this.renderAll();
      }));
    }));
    const selecting = !!this.plugin.selecting;
    // Champ de recherche avec loupe, libellé lisible par les lecteurs d'écran.
    const searchBox = bar.createDiv({ cls: "index-coffre-search-box", attr: { role: "search" } });
    this.icon(searchBox, "search", "index-coffre-search-icon");
    const search = searchBox.createEl("input", { type: "search", cls: "index-coffre-search", attr: { placeholder: "Rechercher dans l'index…", "aria-label": "Rechercher dans l'index", enterkeyhint: "search" } });
    search.value = s.search;
    search.addEventListener("input", () => {
      s.search = search.value;
      this.renderTable();
    });
    // Menu « ⋯ » : sélection multiple et options d'affichage.
    const more = bar.createEl("button", { cls: `index-coffre-tool index-coffre-more${selecting ? " is-active" : ""}`, attr: { "aria-label": "Plus d'options" } });
    this.icon(more, "more-horizontal");
    more.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.toggleMorePanel(more);
    });

    this.countEl = el.createEl("p", { cls: "index-coffre-meta" });
    this.tableWrap = el.createDiv({ cls: "index-coffre-scroll" });
    this.selCountEl = null;
    this.selBtns = null;
    // Pied collé en bas de l'écran : barre de défilement horizontale (ordinateur) et barre de sélection.
    const footer = el.createDiv({ cls: "index-coffre-footer" });
    this.footerEl = footer;
    this.setupHScroll(footer);
    if (this.plugin.selecting) this.renderSelBar(footer);
    this.renderTable();
    this.setupMobileInset();
  }
  // Sur mobile, la barre de navigation flottante d'Obsidian recouvre le bas de l'écran :
  // le pied (barre de sélection) est remonté juste au-dessus d'elle.
  setupMobileInset() {
    if (!(obsidian.Platform && obsidian.Platform.isMobile)) return;
    if (!this.insetHooked) {
      this.insetHooked = true;
      const place = () => {
        this.placeMobileFooter();
        window.requestAnimationFrame(() => this.placeMobileFooter());
        window.setTimeout(() => this.placeMobileFooter(), 350);
      };
      this.registerDomEvent(window, "scroll", place, { capture: true, passive: true });
      this.registerDomEvent(window, "resize", place);
      this.registerEvent(this.plugin.app.workspace.on("layout-change", place));
      this.registerEvent(this.plugin.app.workspace.on("active-leaf-change", place));
    }
    this.placeMobileFooter();
    window.requestAnimationFrame(() => this.placeMobileFooter());
  }
  placeMobileFooter() {
    const footer = this.footerEl;
    if (!footer || !footer.isConnected) return;
    let inset = 0;
    const nav = document.querySelector(".mobile-navbar");
    if (nav) {
      const nr = nav.getBoundingClientRect();
      const visible = nr.height > 0 && getComputedStyle(nav).display !== "none" && getComputedStyle(nav).visibility !== "hidden";
      if (visible) {
        let scroller = footer.parentElement;
        while (scroller && scroller !== document.body) {
          const oy = getComputedStyle(scroller).overflowY;
          if ((oy === "auto" || oy === "scroll") && scroller.scrollHeight > scroller.clientHeight) break;
          scroller = scroller.parentElement;
        }
        const bottom = scroller && scroller !== document.body ? scroller.getBoundingClientRect().bottom : window.innerHeight;
        inset = Math.max(0, Math.round(bottom - nr.top + 8));
      }
    }
    const px = inset + "px";
    if (footer.style.bottom !== px) footer.style.bottom = px;
    if (footer.style.marginBottom !== px) footer.style.marginBottom = px;
    footer.toggleClass("has-navbar-inset", inset > 0);
  }
  groupsOf(rows) {
    const s = this.state;
    if (!s.groupKey) return [{ name: null, rows }];
    const groups = new Map();
    rows.forEach((r) => {
      const g = groupValue(r, s.groupKey);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(r);
    });
    return [...groups.keys()].sort().map((g) => ({ name: g, rows: groups.get(g) }));
  }
  groupHeader(parent, g, tag, colspan) {
    const s = this.state;
    const closed = s.collapsed.includes(g.name);
    let target;
    let head;
    if (tag === "tr") {
      head = parent.createEl("tr", { cls: "index-coffre-group" });
      target = head.createEl("td", { attr: { colspan: String(colspan) } });
    } else {
      head = parent.createDiv({ cls: "index-coffre-group" });
      target = head;
    }
    this.icon(target, closed ? "chevron-right" : "chevron-down");
    if (s.groupKey === "type") this.icon(target, TYPE_ICONS[g.name] || "file");
    target.createSpan({ cls: "index-coffre-group-name", text: g.name });
    target.createSpan({ cls: "index-coffre-group-count", text: String(g.rows.length) });
    head.addEventListener("click", () => {
      s.collapsed = closed ? s.collapsed.filter((x) => x !== g.name) : s.collapsed.concat(g.name);
      this.renderTable();
    });
    return closed;
  }
  // Clic sur une ligne, une carte ou un élément : ouvre directement la page (Cmd/Ctrl = nouvel onglet).
  openItem(r, e) {
    const target = r.chemin || r.nom;
    if (!target) return;
    if (r.estDossier) {
      const folder = this.app.vault.getAbstractFileByPath(target);
      if (folder instanceof obsidian.TFolder) this.plugin.revealMetaPanel(true, folder);
      return;
    }
    this.app.workspace.openLinkText(target, this.sourcePath, obsidian.Keymap.isModEvent(e));
  }
  toggleOpen(r) {
    const s = this.state;
    s.open = s.open === this.rowKey(r) ? null : this.rowKey(r);
    this.renderTable();
  }
  // Barre de défilement horizontale dessinée par le module (la barre native de macOS est masquée
  // tant qu'on ne défile pas, et le collage CSS ne tient pas en aperçu en direct).
  // Elle se place sous le tableau, ou en bas de la zone visible de la note quand le bas du tableau est hors écran.
  setupHScroll(footer) {
    if (this.resizeObs) this.resizeObs.disconnect();
    this.resizeObs = null;
    this.observedContent = null;
    if (this.hbar) this.hbar.remove();
    this.hbar = null;
    if (obsidian.Platform && obsidian.Platform.isMobile) return;
    const wrap = this.tableWrap;
    const slot = footer.createDiv({ cls: "index-coffre-hscroll-slot" });
    this.hslot = slot;
    const hbar = slot.createDiv({ cls: "index-coffre-hbar", attr: { "aria-hidden": "true" } });
    const thumb = hbar.createDiv({ cls: "index-coffre-hbar-thumb" });
    this.hbar = hbar;
    this.hthumb = thumb;
    wrap.addClass("has-hscroll");
    wrap.addEventListener("scroll", () => this.updateThumb(), { passive: true });
    // Glisser le curseur
    thumb.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      thumb.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startLeft = wrap.scrollLeft;
      const move = (ev) => {
        const track = hbar.clientWidth - thumb.offsetWidth;
        const max = wrap.scrollWidth - wrap.clientWidth;
        if (track > 0) wrap.scrollLeft = startLeft + ((ev.clientX - startX) * max) / track;
      };
      const up = () => {
        thumb.removeEventListener("pointermove", move);
        thumb.removeEventListener("pointerup", up);
        thumb.removeEventListener("pointercancel", up);
        hbar.removeClass("is-dragging");
      };
      hbar.addClass("is-dragging");
      thumb.addEventListener("pointermove", move);
      thumb.addEventListener("pointerup", up);
      thumb.addEventListener("pointercancel", up);
    });
    // Clic sur le rail : avance ou recule d'une largeur visible
    hbar.addEventListener("click", (e) => e.stopPropagation());
    hbar.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      if (e.target !== hbar) return;
      const r = thumb.getBoundingClientRect();
      wrap.scrollBy({ left: (e.clientX < r.left ? -1 : 1) * wrap.clientWidth * 0.9, behavior: "smooth" });
    });
    // Molette ou pavé tactile au-dessus de la barre
    hbar.addEventListener(
      "wheel",
      (e) => {
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        if (!d) return;
        e.preventDefault();
        wrap.scrollLeft += d;
      },
      { passive: false }
    );
    if (!this.placeHooked) {
      this.placeHooked = true;
      const place = () => this.placeHScroll();
      this.registerDomEvent(window, "scroll", place, { capture: true, passive: true });
      this.registerDomEvent(window, "resize", place);
      this.registerEvent(this.plugin.app.workspace.on("layout-change", place));
      this.registerEvent(this.plugin.app.workspace.on("active-leaf-change", place));
      this.register(() => this.hbar && this.hbar.remove());
    }
    if (typeof ResizeObserver === "function") {
      this.resizeObs = new ResizeObserver(() => this.updateHScroll());
      this.resizeObs.observe(wrap);
    }
  }
  updateThumb() {
    const hbar = this.hbar;
    const wrap = this.tableWrap;
    if (!hbar || !wrap) return;
    const max = wrap.scrollWidth - wrap.clientWidth;
    const w = hbar.clientWidth;
    const tw = Math.max(40, (w * wrap.clientWidth) / Math.max(1, wrap.scrollWidth));
    this.hthumb.style.width = `${tw}px`;
    this.hthumb.style.transform = `translateX(${max > 0 ? ((w - tw) * wrap.scrollLeft) / max : 0}px)`;
  }
  updateHScroll() {
    const hbar = this.hbar;
    if (!hbar || !this.tableWrap) return;
    const wrap = this.tableWrap;
    const content = wrap.firstElementChild;
    if (content && this.resizeObs && this.observedContent !== content) {
      if (this.observedContent) this.resizeObs.unobserve(this.observedContent);
      this.resizeObs.observe(content);
      this.observedContent = content;
    }
    const overflow = wrap.scrollWidth > wrap.clientWidth + 1;
    hbar.toggleClass("is-hidden", !overflow);
    this.hslot.toggleClass("is-empty", !overflow);
    this.placeHScroll();
  }
  placeHScroll() {
    const hbar = this.hbar;
    const wrap = this.tableWrap;
    if (!hbar || !wrap) return;
    const scroller = wrap.isConnected ? wrap.closest(".cm-scroller, .markdown-preview-view, .markdown-reading-view") : null;
    let float = false;
    let sr, wr;
    if (scroller && !hbar.hasClass("is-hidden")) {
      sr = scroller.getBoundingClientRect();
      wr = wrap.getBoundingClientRect();
      float = sr.height > 0 && wr.width > 0 && wr.top < sr.bottom - 60 && wr.bottom > sr.bottom;
    }
    if (!float) {
      if (hbar.parentElement !== this.hslot) this.hslot.appendChild(hbar);
      hbar.removeClass("is-floating");
      hbar.style.left = hbar.style.width = hbar.style.top = "";
    } else {
      // Rattachée au document pour échapper aux conteneurs d'Obsidian qui cassent la position fixe.
      const body = wrap.ownerDocument.body;
      if (hbar.parentElement !== body) body.appendChild(hbar);
      const left = Math.max(wr.left, sr.left);
      const right = Math.min(wr.right, sr.right);
      hbar.addClass("is-floating");
      hbar.style.left = `${left}px`;
      hbar.style.width = `${Math.max(0, right - left)}px`;
      hbar.style.top = `${sr.bottom - 16}px`;
    }
    this.updateThumb();
  }
  onunload() {
    if (this.resizeObs) this.resizeObs.disconnect();
    this.resizeObs = null;
  }
  renderTable() {
    window.requestAnimationFrame(() => this.updateHScroll());
    const s = this.state;
    const rows = this.filtered();
    this.countEl.setText(`${rows.length} élément${rows.length > 1 ? "s" : ""} sur ${this.rows.length}`);
    const wrap = this.tableWrap;
    wrap.empty();
    // Liste et galerie tiennent dans la largeur : pas de défilement horizontal.
    wrap.toggleClass("is-fit", s.viewType === "liste" || s.viewType === "galerie");
    if (!rows.length) {
      wrap.createEl("p", { cls: "index-coffre-meta", text: "Aucun élément ne correspond." });
      return;
    }
    const groups = this.groupsOf(rows);
    if (s.viewType === "liste") return this.renderList(wrap, groups);
    if (s.viewType === "galerie") return this.renderGallery(wrap, groups);
    const table = wrap.createEl("table", { cls: `index-coffre-table${s.lignesFines ? " is-fine" : ""}` });
    const hr = table.createEl("thead").createEl("tr");
    const selecting = !!this.plugin.selecting;
    if (selecting) {
      const th = hr.createEl("th", { cls: "index-coffre-check-cell" });
      const visible = rows.filter((r) => r.chemin);
      const all = visible.length > 0 && visible.every((r) => this.isSelected(r));
      const box = th.createEl("input", { type: "checkbox", cls: "index-coffre-check-all", attr: { "aria-label": "Tout sélectionner" } });
      box.checked = all;
      box.addEventListener("change", () => this.selectVisible(box.checked));
    }
    for (const col of COLUMNS.filter((c) => this.shown(c.key))) {
      const th = hr.createEl("th", { cls: "index-coffre-sortable" });
      th.createSpan({ text: col.label });
      if (s.sortKey === col.key) this.icon(th, s.sortDir === 1 ? "arrow-up" : "arrow-down", "index-coffre-icon index-coffre-sort-icon");
      th.addEventListener("click", () => {
        if (s.sortKey === col.key) s.sortDir = -s.sortDir;
        else {
          s.sortKey = col.key;
          s.sortDir = col.date || col.num ? -1 : 1;
        }
        this.plugin.saveViewState();
        this.renderAll();
      });
    }
    const body = table.createEl("tbody");
    for (const g of groups) {
      if (g.name !== null && this.groupHeader(body, g, "tr", COLUMNS.filter((c) => this.shown(c.key)).length + (selecting ? 1 : 0))) continue;
      g.rows.forEach((r) => this.renderRow(body, r));
    }
  }
  renderList(wrap, groups) {
    const s = this.state;
    const list = wrap.createDiv({ cls: "index-coffre-list" });
    for (const g of groups) {
      if (g.name !== null && this.groupHeader(list, g, "div")) continue;
      for (const r of g.rows) {
        const open = false;
        const selecting = !!this.plugin.selecting;
        const item = list.createDiv({ cls: `index-coffre-item${open && !selecting ? " is-open" : ""}` });
        if (selecting) this.checkbox(item, r, item);
        this.icon(item, TYPE_ICONS[r.type] || "file");
        const name = item.createSpan({ cls: "index-coffre-item-name" });
        if (r.lien && r.chemin && !selecting) this.link(name, r.chemin, r.nom);
        else if (r.chemin) name.createSpan({ text: r.nom });
        else name.createSpan({ cls: "index-coffre-missing", text: r.nom });
        if (r.statut && this.shown("statut")) item.createSpan({ cls: "index-coffre-pill", text: r.statut });
        item.createSpan({ cls: "index-coffre-item-resume", text: this.shown("resume") ? r.resume : "" });
        if (this.shown("type")) item.createSpan({ cls: "index-coffre-type", text: r.type });
        if (this.shown("dossier")) item.createSpan({ cls: "index-coffre-item-folder", text: r.chemin ? folderLabel(r.dossier) : "" });
        const dk = this.shownDateKey();
        if (r[dk] && this.shown(dk)) item.createSpan({ cls: "index-coffre-item-folder index-coffre-date", text: dateLabel(r[dk]), attr: { "aria-label": `${dk === "cree" ? "Créé" : "Modifié"} le ${dateLabel(r[dk])}` } });
        item.addEventListener("click", (e) => this.onItemClick(e, r, item));
        if (open && !selecting) this.renderDetail(list.createDiv({ cls: "index-coffre-detail" }), r);
      }
    }
  }
  renderGallery(wrap, groups) {
    const s = this.state;
    for (const g of groups) {
      if (g.name !== null && this.groupHeader(wrap, g, "div")) continue;
      const grid = wrap.createDiv({ cls: `index-coffre-gallery is-${s.cardSize || "moyenne"}` });
      for (const r of g.rows) {
        const open = false;
        const selecting = !!this.plugin.selecting;
        const card = grid.createDiv({ cls: `index-coffre-card${open && !selecting ? " is-open" : ""}` });
        const top = card.createDiv({ cls: "index-coffre-card-top" });
        const topLeft = top.createDiv({ cls: "index-coffre-card-top-left" });
        if (selecting) this.checkbox(topLeft, r, card);
        this.icon(topLeft, TYPE_ICONS[r.type] || "file", "index-coffre-icon index-coffre-card-icon");
        if (this.shown("type")) top.createSpan({ cls: "index-coffre-type", text: r.type });
        const title = card.createDiv({ cls: "index-coffre-card-title" });
        if (r.lien && r.chemin && !selecting) this.link(title, r.chemin, r.nom);
        else if (r.chemin) title.createSpan({ text: r.nom });
        else title.createSpan({ cls: "index-coffre-missing", text: r.nom });
        if (r.resume && this.shown("resume")) card.createDiv({ cls: "index-coffre-card-resume", text: r.resume });
        const foot = card.createDiv({ cls: "index-coffre-card-foot" });
        if (r.statut && this.shown("statut")) foot.createSpan({ cls: "index-coffre-pill", text: r.statut });
        if (r.chemin && this.shown("dossier")) foot.createSpan({ cls: "index-coffre-item-folder", text: folderLabel(r.dossier) });
        const dk = this.shownDateKey();
        if (r[dk] && this.shown(dk)) foot.createSpan({ cls: "index-coffre-item-folder index-coffre-date", text: `${dk === "cree" ? "Créé" : "Modifié"} le ${dateLabel(r[dk])}` });
        if ((r.liens.length || r.retroliens.length) && (this.shown("liens") || this.shown("retroliens"))) foot.createSpan({ cls: "index-coffre-item-folder", text: `${r.liens.length} lien${r.liens.length > 1 ? "s" : ""} · ${r.retroliens.length} rétrolien${r.retroliens.length > 1 ? "s" : ""}` });
        card.addEventListener("click", (e) => this.onItemClick(e, r, card));
        if (open && !selecting) this.renderDetail(grid.createDiv({ cls: "index-coffre-detail index-coffre-card-detail" }), r);
      }
    }
  }
  shown(key) {
    return !(Array.isArray(this.state.masques) && this.state.masques.includes(key));
  }
  rowKey(r) {
    return r.chemin || `absent:${r.nom}`;
  }

  // --- Sélection multiple (les actions viennent du module « Sélection multiple ») ---

  shownDateKey() {
    return this.state.sortKey === "cree" ? "cree" : "modifie";
  }
  isSelected(r) {
    return !!r.chemin && this.plugin.selection.includes(r.chemin);
  }
  onItemClick(e, r, el) {
    if (e.target && e.target.closest && e.target.closest("a, input")) return;
    if (this.plugin.selecting) this.toggleSelect(r, el);
    else this.openItem(r, e);
  }
  checkbox(parent, r, el) {
    // Les dossiers ne se sélectionnent pas : les actions de « Sélection multiple » visent des fichiers.
    if (!r.chemin || r.estDossier) {
      parent.createSpan({ cls: "index-coffre-check-empty" });
      return null;
    }
    const box = parent.createEl("input", { type: "checkbox", cls: "index-coffre-check", attr: { "aria-label": `Sélectionner « ${r.nom} »` } });
    box.checked = this.isSelected(r);
    el.toggleClass("is-selected", box.checked);
    box.addEventListener("change", () => this.toggleSelect(r, el, box.checked));
    return box;
  }
  toggleSelect(r, el, on) {
    if (!r.chemin || r.estDossier) return;
    const sel = this.plugin.selection;
    const want = on === undefined ? !sel.includes(r.chemin) : on;
    this.plugin.selection = want ? (sel.includes(r.chemin) ? sel : sel.concat(r.chemin)) : sel.filter((p) => p !== r.chemin);
    if (el) {
      el.toggleClass("is-selected", want);
      const box = el.querySelector("input.index-coffre-check");
      if (box) box.checked = want;
    }
    this.updateSelBar();
  }
  selectVisible(on) {
    const paths = this.filtered().filter((r) => r.chemin && !r.estDossier).map((r) => r.chemin);
    const sel = this.plugin.selection;
    this.plugin.selection = on ? sel.concat(paths.filter((p) => !sel.includes(p))) : sel.filter((p) => !paths.includes(p));
    this.renderTable();
  }
  setSelecting(on) {
    this.plugin.selecting = on;
    this.plugin.selection = [];
    this.state.open = null;
    this.renderAll();
  }
  renderSelBar(el) {
    const bar = el.createDiv({ cls: "index-coffre-selbar", attr: { role: "region", "aria-label": "Sélection" } });
    const head = bar.createDiv({ cls: "index-coffre-selbar-head" });
    this.selCountEl = head.createDiv({ cls: "index-coffre-selbar-count", attr: { role: "status", "aria-live": "polite" } });
    const cancel = head.createEl("button", { cls: "index-coffre-selbar-cancel", text: "Annuler", attr: { type: "button" } });
    cancel.addEventListener("click", () => this.setSelecting(false));
    const actions = bar.createDiv({ cls: "index-coffre-selbar-actions" });
    const make = (icon, label, aria, action, extra) => {
      const b = actions.createEl("button", { cls: `index-coffre-selbar-action${extra ? ` ${extra}` : ""}`, attr: { type: "button", "aria-label": aria } });
      this.icon(b, icon, "index-coffre-icon index-coffre-selbar-icon");
      b.createSpan({ text: label });
      b.addEventListener("click", () => this.act(action, b));
      return b;
    };
    this.selBtns = [
      make("folder-input", "Déplacer", "Déplacer vers un dossier", "move"),
      make("tag", "Tag", "Ajouter un tag", "tag"),
      make("trash-2", "Supprimer", "Mettre à la corbeille", "trash", "mod-danger"),
      make("more-horizontal", "Plus", "Plus d'actions", "menu")
    ];
    this.updateSelBar();
  }
  updateSelBar() {
    if (!this.selCountEl) return;
    const n = this.plugin.selection.length;
    this.selCountEl.setText(n ? `${n} sélectionné${n > 1 ? "s" : ""}` : "Touchez des éléments pour les sélectionner");
    (this.selBtns || []).forEach((b) => (b.disabled = n === 0));
    const all = this.tableWrap && this.tableWrap.querySelector("input.index-coffre-check-all");
    if (all) {
      const visible = this.filtered().filter((r) => r.chemin);
      all.checked = visible.length > 0 && visible.every((r) => this.isSelected(r));
    }
  }
  act(action, anchor) {
    const plugins = this.app.plugins && this.app.plugins.plugins;
    const sm = plugins && plugins["selection-multiple"];
    if (!sm || typeof sm.actOn !== "function") {
      new obsidian.Notice("Activez le module « Sélection multiple » (version 0.3.0 ou plus) pour agir sur la sélection.");
      return;
    }
    // Déplacement, corbeille et fusion terminent la sélection.
    sm.actOn(this.plugin.selection.slice(), action, anchor, () => {
      this.plugin.selecting = false;
      this.plugin.selection = [];
      if (this.containerEl.isConnected) this.renderAll();
    });
  }
  renderRow(body, r) {
    const s = this.state;
    const open = false;
    const selecting = !!this.plugin.selecting;
    const tr = body.createEl("tr", { cls: `index-coffre-row${open && !selecting ? " is-open" : ""}` });
    if (selecting) this.checkbox(tr.createEl("td", { cls: "index-coffre-check-cell" }), r, tr);
    const name = tr.createEl("td", { cls: "index-coffre-name" });
    this.icon(name, TYPE_ICONS[r.type] || "file");
    if (r.lien && r.chemin && !selecting) this.link(name, r.chemin, r.nom);
    else if (r.chemin) name.createSpan({ text: r.nom });
    else name.createSpan({ cls: "index-coffre-missing", text: r.nom });
    const on = (k) => this.shown(k);
    if (on("type")) tr.createEl("td").createSpan({ cls: "index-coffre-type", text: r.type });
    if (on("dossier")) tr.createEl("td", { cls: "index-coffre-nowrap", text: r.chemin ? folderLabel(r.dossier) : "" });
    if (on("statut")) {
      const st = tr.createEl("td");
      if (r.statut) st.createSpan({ cls: "index-coffre-pill", text: r.statut });
    }
    if (on("tags")) tr.createEl("td", { text: r.tags });
    if (on("resume")) {
      const td = tr.createEl("td", { cls: "index-coffre-resume", text: r.resume });
      if (r.resumeSource) td.setAttr("title", r.resumeSource === "propriete" ? "Résumé tiré de la propriété « resume »" : "Résumé tiré du début du texte");
    }
    if (on("remplies")) tr.createEl("td", { text: r.remplies || "" });
    for (const c of PAGE_PROPS) if (on(`p:${c.prop}`)) tr.createEl("td", { text: r[`p:${c.prop}`] || "" });
    if (on("liens")) this.links(tr.createEl("td"), r.liens);
    if (on("absents")) tr.createEl("td", { cls: "index-coffre-missing", text: (r.absents || []).join(", ") });
    if (on("retroliens")) this.links(tr.createEl("td"), r.retroliens);
    if (on("taille")) tr.createEl("td", { cls: "index-coffre-nowrap index-coffre-date", text: sizeLabel(r.taille), attr: typeof r.taille === "number" ? { title: `${numLabel(r.taille)} octets` } : {} });
    if (on("texte")) tr.createEl("td", { cls: "index-coffre-nowrap index-coffre-date", text: numLabel(r.texte) });
    if (on("modifie")) tr.createEl("td", { cls: "index-coffre-nowrap index-coffre-date", text: dateLabel(r.modifie, true) });
    if (on("cree")) tr.createEl("td", { cls: "index-coffre-nowrap index-coffre-date", text: dateLabel(r.cree, true) });
    tr.addEventListener("click", (e) => this.onItemClick(e, r, tr));
    if (open && !selecting) {
      const dtr = body.createEl("tr", { cls: "index-coffre-detail-row" });
      this.renderDetail(dtr.createEl("td", { cls: "index-coffre-detail", attr: { colspan: String(COLUMNS.length) } }), r);
    }
  }
  renderDetail(td, r) {
    const file = r.chemin ? this.app.vault.getAbstractFileByPath(r.chemin) : null;
    const grid = td.createDiv({ cls: "index-coffre-props" });
    const line = (label, fill) => {
      const k = grid.createDiv({ cls: "index-coffre-prop-key", text: label });
      const v = grid.createDiv({ cls: "index-coffre-prop-value" });
      fill(v);
      return k;
    };
    line("Chemin", (v) => v.setText(r.chemin || "Page pas encore créée"));
    line("Type", (v) => v.setText(r.type));
    if (r.modifie) line("Modifié", (v) => v.setText(dateLabel(r.modifie, true)));
    if (r.cree) line("Créé", (v) => v.setText(dateLabel(r.cree, true)));
    if (!(file instanceof obsidian.TFile) || file.extension !== "md") {
      // Propriétés venues de « Métadonnées des fichiers.json » (lecture seule ici).
      for (const [key, val] of Object.entries(r.props || {})) line(key, (v) => v.setText(propCell(val)));
      if (r.liens.length) line("Liens sortants", (v) => this.links(v, r.liens));
      if (r.retroliens.length) line("Rétroliens", (v) => this.links(v, r.retroliens));
      td.createEl("p", { cls: "index-coffre-meta", text: file ? "Ouvrez ce fichier : le panneau « Propriétés et rétroliens » permet de modifier ses propriétés et ses liaisons." : "Crée la page pour pouvoir lui ajouter des propriétés." });
      return;
    }
    const cache = this.app.metadataCache.getFileCache(file);
    const fm = mergeProps(this.plugin.jsonProps(file.path), cleanFrontmatter(cache && cache.frontmatter));
    const keys = Object.keys(fm);
    const statuts = [...new Set(this.rows.map((x) => x.statut).filter(Boolean))].sort();
    const listId = `index-coffre-statuts-${Math.random().toString(36).slice(2)}`;
    const dl = td.createEl("datalist", { attr: { id: listId } });
    statuts.forEach((v) => dl.createEl("option", { value: v }));
    const save = async (key, value) => {
      try {
        await this.plugin.setMetaProp(file, key, value);
        new obsidian.Notice(`« ${key} » enregistré dans ${file.basename}.`);
      } catch (err) {
        new obsidian.Notice(`Impossible d'enregistrer : ${err && err.message ? err.message : err}`);
      }
    };
    for (const key of keys) {
      line(key, (v) => {
        const prev = fm[key];
        const long = key === "resume" || key === "résumé" || fmText(prev).length > 60;
        const input = long ? v.createEl("textarea", { cls: "index-coffre-input" }) : v.createEl("input", { type: "text", cls: "index-coffre-input" });
        input.value = fmText(prev);
        if (key === "statut") input.setAttr("list", listId);
        if (Array.isArray(prev)) input.setAttr("placeholder", "Valeurs séparées par des virgules");
        const commit = () => {
          if (input.value === fmText(prev)) return;
          save(key, parseInput(input.value, prev));
        };
        input.addEventListener("blur", commit);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !(long && e.shiftKey)) {
            e.preventDefault();
            input.blur();
          }
        });
        const del = v.createEl("button", { cls: "index-coffre-del clickable-icon", attr: { "aria-label": `Supprimer « ${key} »` } });
        this.icon(del, "trash-2");
        del.addEventListener("click", () => save(key, undefined));
      });
    }
    // Ajouter une propriété
    const add = td.createDiv({ cls: "index-coffre-add" });
    const k = add.createEl("input", { type: "text", cls: "index-coffre-input", attr: { placeholder: "Nouvelle propriété" } });
    const v = add.createEl("input", { type: "text", cls: "index-coffre-input", attr: { placeholder: "Valeur" } });
    const b = add.createEl("button", { text: "Ajouter" });
    b.addEventListener("click", () => {
      const key = k.value.trim();
      if (!key) return;
      save(key, v.value.trim());
    });
    const actions = td.createDiv({ cls: "index-coffre-actions" });
    const open = actions.createEl("button", { cls: "mod-cta", text: "Ouvrir la note" });
    open.addEventListener("click", () => this.app.workspace.openLinkText(file.path, this.sourcePath, false));
    if (r.liens.length || r.retroliens.length) {
      const rel = td.createDiv({ cls: "index-coffre-props" });
      if (r.liens.length) {
        rel.createDiv({ cls: "index-coffre-prop-key", text: "Liens sortants" });
        this.links(rel.createDiv({ cls: "index-coffre-prop-value" }), r.liens);
      }
      if (r.retroliens.length) {
        rel.createDiv({ cls: "index-coffre-prop-key", text: "Rétroliens" });
        this.links(rel.createDiv({ cls: "index-coffre-prop-value" }), r.retroliens);
      }
    }
    // Une mise à jour arrivée pendant la saisie est appliquée quand le panneau perd le focus.
    td.addEventListener("focusout", () => window.setTimeout(() => {
      if (this.pending && !td.contains(document.activeElement)) this.renderAll();
    }, 50));
  }
}

// ---------------------------------------------------------------------------
// Panneau « Propriétés et rétroliens » : propriétés et liaisons des notes, des PDF, images… et des dossiers.
// Les choix sont écrits dans « Métadonnées des fichiers.json » (ou dans l'en-tête de la note, tant que les
// propriétés des notes n'ont pas été déplacées dans le JSON). Pour un dossier, c'est sa « note d'état » :
// elle s'affiche comme une page, mais n'existe que dans ce fichier.
// ---------------------------------------------------------------------------

const META_VIEW = "index-coffre-proprietes-fichier";
const META_DESCRIPTION =
  "Propriétés des notes, des autres fichiers (PDF, images...) et des dossiers. Si « proprietes_des_notes » vaut « json », les propriétés des notes sont écrites ici et plus en tête des notes. Dans « fichiers », clé = chemin du fichier ou de la note (avec .md) depuis la racine du coffre. Dans « dossiers », clé = chemin du dossier, et les propriétés valent pour le dossier et tout son contenu. À lire par le module « Index du coffre » pour ajouter ces propriétés et liens aux entrées des fichiers et des dossiers. « état » = « Archivé » masque une note, un fichier ou un dossier dans Obsidian, sans le déplacer ni le supprimer. « archives » est tenu par le module : mode auto (archivé tout seul, avec le motif), manuel (archivé à la main, jamais retiré tout seul) ou actif (désarchivé à la main, jamais archivé tout seul).";
// Mêmes champs que le modèle « Ressource », pour les notes, les autres fichiers et les dossiers.
// Les champs « domaine » relient des pages de Domaines/<dossier>.
const META_FIELDS = [
  { prop: "resume", label: "Résumé", kind: "texte" },
  { prop: "créé", label: "Créé le", kind: "date" },
  { prop: "format", label: "Format", kind: "domaine", dossier: "Format" },
  { prop: "sujet", label: "Sujet", kind: "domaine", dossier: "Sujet" },
  { prop: "méthode", label: "Méthode", kind: "domaine", dossier: "Méthode" },
  { prop: "aréa", label: "Aréa", kind: "domaine", dossier: "Aréa" },
  { prop: "casquette", label: "Casquette", kind: "domaine", dossier: "Casquette" },
  { prop: "personnes", label: "Personnes", kind: "domaine", dossier: "Personne" }
];

// Fichier autre qu'une note qui peut recevoir des propriétés : tous sauf les fichiers du module lui-même.
function describable(file) {
  return file instanceof obsidian.TFile && file.extension !== "md" && file.path !== JSON_PATH && file.name !== META_NAME && file.name !== HEADERS_NAME;
}
// Note qui peut recevoir des propriétés : toutes sauf la page de l'index.
function isNote(file) {
  return file instanceof obsidian.TFile && file.extension === "md" && file.path !== INDEX_PATH;
}
// Dossier qui peut recevoir une note d'état : tous sauf la racine du coffre.
function describableFolder(folder) {
  return folder instanceof obsidian.TFolder && !!folder.path && folder.path !== "/";
}
// Dossier montré par une vue sans fichier : la page d'un dossier du module « Graphe du coffre ».
function folderOfView(app, view) {
  const state = view && typeof view.getState === "function" ? view.getState() : null;
  const folder = state && typeof state.folder === "string" ? app.vault.getAbstractFileByPath(state.folder) : null;
  return describableFolder(folder) ? folder : null;
}
// Note qui porte le nom de son dossier, rangée dedans.
function isFolderNote(file, folder) {
  return isNote(file) && !!file.parent && file.parent.path === folder.path && file.basename === folder.name;
}
function emptyEntry(fields) {
  const e = {};
  for (const f of fields || META_FIELDS) e[f.prop] = f.kind === "domaine" ? [] : null;
  return e;
}
function nameKey(s) {
  return String(s).normalize("NFC").toLowerCase();
}

// Valeurs proposées pour un texte tapé, sans tenir compte des accents ni des majuscules : d'abord celles qui
// commencent par ce texte, puis celles dont un mot commence ainsi, puis celles qui le contiennent.
// À égalité, les plus utilisées d'abord.
function matchValues(options, text) {
  const plain = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const q = plain(text);
  const rank = (label) => {
    const l = plain(label);
    if (l.startsWith(q)) return 0;
    if (l.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(q))) return 1;
    return l.includes(q) ? 2 : -1;
  };
  return options
    .map((o) => ({ o, r: rank(o.label) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || b.o.count - a.o.count || comparePaths(nameKey(a.o.label), nameKey(b.o.label)))
    .map((x) => x.o);
}

// Liste des valeurs qui existent déjà, sous un champ du panneau. Elle s'ouvre au clic et suit la saisie.
// opts.options() : les valeurs { label, value, count }. opts.pick(valeur) : choix fait.
// opts.current : texte déjà enregistré. Tant qu'il n'a pas changé, toutes les valeurs sont proposées.
// opts.quiet() : vrai quand le champ reprend le curseur tout seul, la liste reste alors fermée.
class ValueSuggest extends obsidian.AbstractInputSuggest {
  constructor(app, input, opts) {
    super(app, input);
    this.opts = opts;
    this.limit = 200;
    this.shown = false;
    // Champ qui a déjà le curseur : un nouveau clic rouvre la liste.
    input.addEventListener("click", () => {
      if (!this.shown) input.dispatchEvent(new Event("input"));
    });
  }
  open() {
    super.open();
    this.shown = true;
  }
  close() {
    super.close();
    this.shown = false;
  }
  getSuggestions(text) {
    if (this.opts.quiet && this.opts.quiet()) return [];
    const typed = text.trim();
    const current = this.opts.current || "";
    // Champ vidé : Entrée doit retirer la valeur, pas choisir la première de la liste.
    if (!typed && current) return [];
    const q = typed === current ? "" : typed;
    const options = this.opts.options();
    const found = matchValues(options, q);
    if (q && !options.some((o) => nameKey(o.label) === nameKey(q))) found.push({ label: q, value: q, create: true });
    return found;
  }
  renderSuggestion(option, el) {
    el.setText(option.create ? `Créer « ${option.label} »` : option.label);
    // Le champ garde le curseur pendant le clic, sinon la saisie en cours serait enregistrée à la place du choix.
    el.addEventListener("mousedown", (e) => e.preventDefault());
  }
  selectSuggestion(option) {
    this.close();
    this.opts.pick(option);
  }
}

class FileMetaView extends obsidian.ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.file = null;
    this.renderToken = 0;
    this.focusProp = null;
    this.quietFocus = false;
  }
  getViewType() {
    return META_VIEW;
  }
  getDisplayText() {
    return this.file instanceof obsidian.TFolder ? "Propriétés du dossier" : "Propriétés et rétroliens";
  }
  getIcon() {
    return "tag";
  }
  async onOpen() {
    this.contentEl.addClass("index-coffre-fiche");
    const ws = this.app.workspace;
    this.registerEvent(ws.on("active-leaf-change", (leaf) => this.followLeaf(leaf)));
    this.registerEvent(ws.on("file-open", () => this.followLeaf(ws.activeLeaf)));
    const refresh = () => {
      if (this.editing()) this.pending = true;
      else this.render();
    };
    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (f && f.name === META_NAME) refresh();
      })
    );
    // Texte ou en-tête de la note affichée modifié : ses liens et ses rétroliens peuvent changer.
    this.registerEvent(
      this.app.metadataCache.on("changed", (f) => {
        if (f && f === this.file) refresh();
      })
    );
    this.registerDomEvent(this.contentEl, "focusout", () =>
      window.setTimeout(() => {
        if (this.pending && !this.editing()) this.render();
      }, 50)
    );
    this.registerEvent(
      this.app.vault.on("rename", (f) => {
        if (f === this.file) this.render();
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        if (f === this.file) this.show(null);
      })
    );
    this.show(this.plugin.lastDescribable || null);
  }
  async onClose() {
    this.contentEl.empty();
  }
  // Suit l'onglet actif. Un clic dans le panneau ou dans une autre barre latérale garde le fichier affiché.
  // Un dossier reste affiché tant qu'aucun fichier n'est ouvert, par exemple quand le graphe passe au premier plan,
  // et quand le clic sur ce dossier ouvre sa note du même nom (Graphe du coffre).
  followLeaf(leaf) {
    if (!leaf || leaf.view === this) return;
    const f = leaf.view instanceof obsidian.FileView ? leaf.view.file : null;
    const opened = f ? null : folderOfView(this.app, leaf.view);
    if (opened) return this.show(opened);
    const kept = this.file instanceof obsidian.TFolder ? this.file : null;
    if (kept && (!f || (this.plugin.clickedFolder === kept.path && isFolderNote(f, kept)))) return;
    const root = leaf.getRoot ? leaf.getRoot() : null;
    if (!(leaf.view instanceof obsidian.FileView) && root && root !== this.app.workspace.rootSplit) return;
    this.show(describable(f) || isNote(f) ? f : null);
  }
  show(file) {
    if (file === this.file && this.contentEl.childElementCount > 0) return;
    this.file = file;
    this.focusProp = null;
    // Titre de l'onglet : « Propriétés du dossier » ou « Propriétés et rétroliens ».
    if (this.leaf && typeof this.leaf.updateHeader === "function") {
      try {
        this.leaf.updateHeader();
      } catch (err) {}
    }
    this.render();
  }
  editing() {
    const a = document.activeElement;
    return !!a && this.contentEl.contains(a) && (a.tagName === "INPUT" || a.tagName === "TEXTAREA");
  }
  // Attention : ne pas nommer ces méthodes « icon », « open » ou « save ». Obsidian utilise déjà ces noms
  // dans ses vues (« icon » est une propriété, « open » ouvre la vue). Les remplacer empêche le panneau de s'afficher.
  addIconEl(parent, name, cls) {
    const span = parent.createSpan({ cls: cls || "index-coffre-icon" });
    try {
      obsidian.setIcon(span, name);
    } catch (err) {}
    return span;
  }
  openTarget(target, e) {
    // Un dossier s'affiche dans ce même panneau (sa note d'état).
    const folder = this.app.vault.getAbstractFileByPath(target);
    if (describableFolder(folder)) return this.show(folder);
    this.app.workspace.openLinkText(target, this.file ? this.file.path : "", e ? obsidian.Keymap.isModEvent(e) : false);
  }
  async saveProp(prop, value) {
    const file = this.file;
    if (!file) return;
    try {
      await this.plugin.setMetaProp(file, prop, value);
    } catch (err) {
      new obsidian.Notice(`Impossible d'enregistrer « ${prop} » : ${err && err.message ? err.message : err}`);
    }
    if (file !== this.file) return;
    // Pendant la saisie dans un autre champ, l'affichage est rafraîchi quand ce champ perd le focus.
    if (this.editing() && !this.focusProp) this.pending = true;
    else await this.render();
  }

  async render() {
    const token = ++this.renderToken;
    this.pending = false;
    const file = this.file;
    const data = file ? await this.plugin.readMetaData() : { entries: {}, folders: {} };
    if (token !== this.renderToken) return;
    const note = isNote(file);
    const el = this.contentEl;
    el.empty();
    if (!file) {
      this.renderEmpty(el);
      return;
    }
    const isDir = file instanceof obsidian.TFolder;
    const head = el.createDiv({ cls: "index-coffre-fiche-titre" });
    this.addIconEl(head, isDir ? "folder" : note ? "file-text" : TYPE_ICONS[formatOf(file.extension)] || "file");
    head.createSpan({ text: note ? file.basename : file.name });
    el.createDiv({ cls: "index-coffre-fiche-dossier", text: isDir ? `Dossier · ${folderLabel(folderOf(file.path))}` : folderLabel(folderOf(file.path)) });
    if (data === null) {
      el.createDiv({ cls: "index-coffre-fiche-vide", text: `« ${META_NAME} » est illisible. Corrigez-le avant de modifier les propriétés.` });
      return;
    }
    // « État » en premier, pour tous : c'est lui qui dit si l'élément est archivé.
    const fields = [STATE_FIELD].concat(META_FIELDS);
    const json = isDir ? data.folders[file.path] : data.entries[file.path];
    const stored = note ? mergeProps(isPlainObject(json) ? json : {}, this.plugin.headerProps(file)) : json;
    const entry = Object.assign(emptyEntry(fields), isPlainObject(stored) ? stored : {});
    const grid = el.createDiv({ cls: "index-coffre-fiche-props" });
    const row = (label) => {
      grid.createDiv({ cls: "index-coffre-prop-key", text: label });
      return grid.createDiv({ cls: "index-coffre-prop-value" });
    };
    for (const field of fields) {
      const cell = row(field.label);
      if (field.kind === "texte") this.textField(cell, field, entry[field.prop], data);
      else if (field.kind === "date") this.dateField(cell, field, entry[field.prop]);
      else this.domainField(cell, field, entry[field.prop], data);
      if (field.prop === STATE_PROP) this.archiveRow(cell, file, isArchivedValue(entry[STATE_PROP]), data.archives[file.path]);
    }
    // Propriétés ajoutées à la main dans le fichier JSON (par exemple statut ou tags).
    for (const key of Object.keys(entry)) {
      if (fields.some((f) => f.prop === key)) continue;
      const cell = row(key.charAt(0).toUpperCase() + key.slice(1));
      if (Array.isArray(entry[key]) && entry[key].every((v) => !isPlainObject(v) && !Array.isArray(v))) this.listField(cell, { prop: key }, entry[key], data);
      else if (entry[key] !== null && typeof entry[key] === "object") cell.createSpan({ cls: "index-coffre-fiche-aucun", text: fmText(entry[key]) });
      else this.textField(cell, { prop: key }, entry[key], data, true);
    }
    this.addField(el, data, Object.keys(entry));

    // Liaisons : liens sortants (venus des propriétés) et rétroliens (notes et fichiers qui pointent ici).
    // Un dossier n'a pas de rétroliens : Obsidian ne permet pas de lier un dossier.
    const mc = this.app.metadataCache;
    const out = [];
    const seen = new Set();
    const addOut = (target, missing) => {
      if (target === file.path || seen.has(target)) return;
      seen.add(target);
      out.push({ target, label: missing ? target.split("/").pop() : labelOf(target), missing });
    };
    for (const lp of linksInValue(entry)) {
      const dest = mc.getFirstLinkpathDest(lp, file.path);
      addOut(dest ? dest.path : lp, !dest);
    }
    // Note : les liens écrits dans son texte comptent aussi.
    if (note) {
      for (const p of Object.keys((mc.resolvedLinks || {})[file.path] || {}).sort(comparePaths)) addOut(p, false);
      for (const p of Object.keys((mc.unresolvedLinks || {})[file.path] || {}).sort(comparePaths)) addOut(p, true);
    }
    const rel = el.createDiv({ cls: "index-coffre-fiche-liaisons" });
    rel.createDiv({ cls: "index-coffre-fiche-section", text: "Liaisons" });
    const relGrid = rel.createDiv({ cls: "index-coffre-fiche-props" });
    relGrid.createDiv({ cls: "index-coffre-prop-key", text: "Liens sortants" });
    const outCell = relGrid.createDiv({ cls: "index-coffre-prop-value index-coffre-fiche-liens" });
    if (!out.length) outCell.createSpan({ cls: "index-coffre-fiche-aucun", text: "Aucun" });
    out.forEach((l) => this.linkChip(outCell, l.target, l.label, l.missing));
    if (!isDir) {
      const back = this.plugin.backlinksOf(file.path, data);
      relGrid.createDiv({ cls: "index-coffre-prop-key", text: back.length > 1 ? `Rétroliens (${back.length})` : "Rétroliens" });
      const backCell = relGrid.createDiv({ cls: "index-coffre-prop-value index-coffre-fiche-liens" });
      if (!back.length) backCell.createSpan({ cls: "index-coffre-fiche-aucun", text: "Aucun" });
      back.forEach((p) => this.linkChip(backCell, p, labelOf(p), false));
    }

    if (this.focusProp) {
      const input = el.querySelector(`[data-prop="${CSS.escape(this.focusProp)}"]`);
      this.focusProp = null;
      this.quietFocus = true;
      if (input) input.focus();
      this.quietFocus = false;
    }
  }
  // Rien d'affiché : rappel de l'usage, et accès direct au dossier de la note ouverte.
  renderEmpty(el) {
    const box = el.createDiv({ cls: "index-coffre-fiche-vide" });
    box.createDiv({ text: "Ouvrez une note ou un fichier (PDF, image…) pour voir et modifier ses propriétés et ses rétroliens. Pour un dossier, cliquez dessus dans la barre de gauche." });
    const active = this.app.workspace.getActiveFile();
    const parent = active ? active.parent : null;
    if (describableFolder(parent)) {
      const b = box.createEl("button", { cls: "index-coffre-fiche-bouton-dossier" });
      this.addIconEl(b, "folder");
      b.createSpan({ text: `Propriétés du dossier « ${parent.name} »` });
      b.addEventListener("click", () => this.show(parent));
    }
  }
  linkChip(parent, target, label, missing) {
    const a = parent.createEl("a", { cls: `internal-link index-coffre-fiche-lien${missing ? " is-unresolved" : ""}`, text: label, href: target });
    a.addEventListener("click", (e) => {
      e.preventDefault();
      this.openTarget(target, e);
    });
    return a;
  }
  // Sous « État » : d'où vient l'archive, et le bouton pour archiver ou désarchiver à la main.
  archiveRow(cell, target, archived, mark) {
    const above = archived ? null : ancestorsOf(target.path).find((p) => this.plugin.archivedPaths.has(p));
    const line = cell.createDiv({ cls: "index-coffre-fiche-archive" });
    cell.addClass("index-coffre-fiche-etat");
    if (archived || above) {
      const known = isPlainObject(mark) ? mark : {};
      const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(known.le || "");
      const date = day ? ` le ${day[3]}/${day[2]}/${day[1]}` : "";
      const text = above
        ? `Archivé avec le dossier « ${labelOf(above)} »`
        : known.mode === "auto"
          ? `Archivé automatiquement${date} : ${REASONS[known.motif] || "règle inconnue"}`
          : `Archivé à la main${date}`;
      line.createDiv({ cls: "index-coffre-fiche-aucun", text });
    }
    const b = line.createEl("button", { cls: "index-coffre-fiche-bouton-archive" });
    this.addIconEl(b, above ? "folder" : archived ? "archive-restore" : "archive");
    b.createSpan({ text: above ? "Voir ce dossier" : archived ? "Désarchiver" : "Archiver" });
    b.addEventListener("click", async () => {
      if (above) return this.show(this.app.vault.getAbstractFileByPath(above));
      try {
        await (archived ? this.plugin.unarchive(target) : this.plugin.setState(target, ARCHIVED));
      } catch (err) {
        new obsidian.Notice(`Impossible de changer l'état : ${err && err.message ? err.message : err}`);
      }
      if (target === this.file) await this.render();
    });
  }
  // Liste des valeurs déjà utilisées, sous un champ.
  suggest(input, options, pick, current) {
    return new ValueSuggest(this.app, input, { options, pick, current, quiet: () => this.quietFocus });
  }
  textField(cell, field, value, data, deletable) {
    const text = fmText(value);
    const long = field.prop === "resume" || text.length > 40 || text.includes("\n");
    const input = long ? cell.createEl("textarea", { cls: "index-coffre-input" }) : cell.createEl("input", { type: "text", cls: "index-coffre-input" });
    input.value = text;
    // Valeur relue dans le champ : le navigateur peut changer les retours à la ligne.
    const shown = input.value;
    input.setAttr("data-prop", field.prop);
    input.setAttr("placeholder", Array.isArray(value) ? "Valeurs séparées par des virgules" : "Vide");
    let picked = null;
    let list = null;
    if (!long && !Array.isArray(value)) {
      const known = this.plugin.knownValues(field.prop, data, this.file.path);
      const pick = (option) => {
        picked = option;
        input.value = fmText(option.value);
        input.blur();
      };
      list = this.suggest(input, () => known, pick, shown);
    }
    input.addEventListener("blur", () => {
      if (input.value === shown) return;
      // Un choix garde le type de la valeur d'origine, par exemple un nombre.
      const v = picked && fmText(picked.value) === input.value ? picked.value : parseInput(input.value, value);
      this.saveProp(field.prop, v === "" ? null : v);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !(long && e.shiftKey) && !(list && list.shown)) {
        e.preventDefault();
        input.blur();
      }
    });
    if (deletable) {
      const del = cell.createEl("button", { cls: "index-coffre-del clickable-icon", attr: { "aria-label": `Supprimer « ${field.prop} »` } });
      this.addIconEl(del, "trash-2");
      del.addEventListener("click", () => this.saveProp(field.prop, undefined));
    }
  }
  dateField(cell, field, value) {
    const text = typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : "";
    const input = cell.createEl("input", { type: "date", cls: "index-coffre-input" });
    input.value = text;
    input.setAttr("data-prop", field.prop);
    input.addEventListener("change", () => {
      if (input.value === text) return;
      this.saveProp(field.prop, input.value || null);
    });
    const today = cell.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Aujourd'hui" } });
    this.addIconEl(today, "calendar-check");
    today.addEventListener("click", () => {
      const d = new Date();
      this.saveProp(field.prop, `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`);
    });
  }
  // Champ qui ajoute une valeur à une liste. Taper une partie d'un nom connu puis quitter le champ n'ajoute rien :
  // sans cela, « art » créerait une page « art » à côté d'« Article ».
  adder(parent, field, options, add) {
    const input = parent.createEl("input", { type: "text", cls: "index-coffre-input", attr: { placeholder: "Ajouter…", enterkeyhint: "done" } });
    input.setAttr("data-prop", field.prop);
    let busy = false;
    const commit = async (option) => {
      if (busy) return;
      busy = true;
      input.value = "";
      try {
        await add(option);
      } catch (err) {
        new obsidian.Notice(`Impossible d'ajouter « ${option.label} » : ${err && err.message ? err.message : err}`);
      } finally {
        busy = false;
      }
    };
    const typed = () => {
      const text = input.value.trim();
      return text ? options.find((o) => nameKey(o.label) === nameKey(text)) || { label: text, value: text, create: true } : null;
    };
    const list = this.suggest(input, () => options, commit);
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || list.shown) return;
      e.preventDefault();
      const option = typed();
      if (option) commit(option);
    });
    input.addEventListener("blur", () => {
      const option = typed();
      if (option && !(option.create && matchValues(options, option.label).length)) commit(option);
    });
  }
  domainField(cell, field, value, data) {
    const values = Array.isArray(value) ? value.slice() : value === null || value === undefined || value === "" ? [] : [value];
    cell.addClass("index-coffre-fiche-domaine");
    const chips = cell.createDiv({ cls: "index-coffre-fiche-liens" });
    const mc = this.app.metadataCache;
    values.forEach((v, i) => {
      const lp = linksInValue(v)[0];
      const dest = lp ? mc.getFirstLinkpathDest(lp, this.file.path) : null;
      const chip = chips.createSpan({ cls: "index-coffre-fiche-chip" });
      if (lp) this.linkChip(chip, dest ? dest.path : lp, propCell(v), !dest);
      else chip.createSpan({ text: propCell(v) });
      const x = chip.createEl("button", { cls: "index-coffre-fiche-retirer clickable-icon", attr: { "aria-label": `Retirer « ${propCell(v)} »` } });
      this.addIconEl(x, "x");
      x.addEventListener("click", () => {
        values.splice(i, 1);
        this.saveProp(field.prop, values);
      });
    });
    // Valeurs proposées : les pages existantes de Domaines/<dossier>, les plus utilisées d'abord.
    const used = new Map(this.plugin.knownValues(field.prop, data, this.file.path).map((o) => [nameKey(o.label), o.count]));
    const present = new Set(values.map((v) => nameKey(propCell(v))));
    const options = this.plugin
      .domainPages(field.dossier)
      .map((p) => ({ label: p.basename, value: p.basename, count: used.get(nameKey(p.basename)) || 0 }))
      .filter((o) => !present.has(nameKey(o.label)));
    this.adder(cell, field, options, async (option) => {
      const link = await this.plugin.domainLink(field.dossier, option.label);
      const target = linksInValue(link)[0] || link;
      if (!values.some((v) => nameKey(linksInValue(v)[0] || v) === nameKey(target))) values.push(link);
      this.focusProp = field.prop;
      await this.saveProp(field.prop, values);
    });
  }
  // Liste quelconque (par exemple « projets » ou « liens ») : une étiquette par valeur, qu'on retire ou qu'on ajoute.
  // Un nom de note existante devient un lien si la liste contient déjà des liens ou si elle est vide.
  listField(cell, field, value, data) {
    const values = value.slice();
    cell.addClass("index-coffre-fiche-domaine");
    const chips = cell.createDiv({ cls: "index-coffre-fiche-liens" });
    const mc = this.app.metadataCache;
    values.forEach((v, i) => {
      const lp = linksInValue(v)[0];
      const dest = lp ? mc.getFirstLinkpathDest(lp, this.file.path) : null;
      const chip = chips.createSpan({ cls: "index-coffre-fiche-chip" });
      if (lp) this.linkChip(chip, dest ? dest.path : lp, propCell(v), !dest);
      else chip.createSpan({ text: propCell(v) });
      const x = chip.createEl("button", { cls: "index-coffre-fiche-retirer clickable-icon", attr: { "aria-label": `Retirer « ${propCell(v)} »` } });
      this.addIconEl(x, "x");
      x.addEventListener("click", () => {
        values.splice(i, 1);
        this.saveProp(field.prop, values);
      });
    });
    const links = values.length === 0 || values.some((v) => linksInValue(v).length > 0);
    // Valeurs déjà utilisées dans cette propriété, puis, pour une liste de liens, toutes les notes du coffre.
    const known = this.plugin.knownValues(field.prop, data, this.file.path);
    if (links) {
      const labels = new Set(known.map((o) => nameKey(o.label)));
      for (const f of this.app.vault.getMarkdownFiles()) {
        if (f.path === INDEX_PATH || f === this.file || labels.has(nameKey(f.basename))) continue;
        labels.add(nameKey(f.basename));
        known.push({ label: f.basename, value: `[[${f.path.replace(/\.md$/i, "")}|${f.basename}]]`, count: 0 });
      }
    }
    const present = new Set(values.map((v) => nameKey(propCell(v))));
    const options = known.filter((o) => !present.has(nameKey(o.label)));
    const line = cell.createDiv({ cls: "index-coffre-fiche-ligne" });
    this.adder(line, field, options, (option) => {
      if (!values.some((v) => sameValue(v, option.value))) values.push(option.value);
      this.focusProp = field.prop;
      return this.saveProp(field.prop, values);
    });
    const del = line.createEl("button", { cls: "index-coffre-del clickable-icon", attr: { "aria-label": `Supprimer « ${field.prop} »` } });
    this.addIconEl(del, "trash-2");
    del.addEventListener("click", () => this.saveProp(field.prop, undefined));
  }
  addField(el, data, taken) {
    const add = el.createDiv({ cls: "index-coffre-add" });
    const k = add.createEl("input", { type: "text", cls: "index-coffre-input", attr: { placeholder: "Nouvelle propriété" } });
    const v = add.createEl("input", { type: "text", cls: "index-coffre-input", attr: { placeholder: "Valeur" } });
    const b = add.createEl("button", { text: "Ajouter" });
    // Noms de propriétés déjà utilisés dans le coffre, puis valeurs déjà données à la propriété choisie.
    const names = this.plugin.knownProps(data).filter((o) => !taken.includes(o.label));
    const known = () => this.plugin.knownValues(k.value.trim(), data, this.file.path);
    let picked = null;
    this.suggest(k, () => names, (option) => {
      k.value = option.label;
      v.focus();
    });
    this.suggest(v, known, (option) => {
      picked = option;
      v.value = option.label;
    });
    b.addEventListener("click", () => {
      const key = k.value.trim();
      if (!key) return;
      const text = v.value.trim();
      if (picked && picked.label === text) return this.saveProp(key, known().some((o) => o.list) ? [picked.value] : picked.value);
      const link = /^\[\[[^\]]+\]\]$/.test(text);
      this.saveProp(key, link ? [text] : text.includes(",") ? text.split(",").map((x) => x.trim()).filter(Boolean) : text || null);
    });
  }
}

// ---------------------------------------------------------------------------
// Archives
// Une note, un fichier ou un dossier est archivé quand sa propriété « état » vaut « Archivé ». Rien n'est
// déplacé ni supprimé. La partie « archives » du JSON garde l'origine de chaque archive :
// - auto : archivé par le module. Retiré tout seul dès que le fichier est modifié ou que le motif disparaît.
// - manuel (ou aucune indication) : archivé à la main, jamais retiré tout seul.
// - actif : désarchivé à la main, jamais archivé tout seul. Pour un dossier, vaut aussi pour son contenu.
// ---------------------------------------------------------------------------

const STATE_PROP = "état";
const ARCHIVED = "Archivé";
const STATE_FIELD = { prop: STATE_PROP, label: "État", kind: "texte" };
const ARCHIVES_EVENT = "index-coffre:archives";
const ARCHIVE_MONTHS = 2;
const EMPTY_DAYS = 7;
const DAY_MS = 24 * 3600 * 1000;
const REASONS = {
  anciennete: "pas modifié depuis plus de 2 mois",
  vide: "note vide",
  categorie: "page de catégorie vide et reliée à rien",
  doublon: "même texte qu'une note plus récente",
  dossier: "tout son contenu est archivé"
};
// Remplies toutes seules à la création d'une page : elles ne disent rien de son contenu.
const AUTO_PROPS = new Set(["créé", "created", "type", STATE_PROP]);

const isArchivedValue = (v) => typeof v === "string" && v.trim().normalize("NFC") === ARCHIVED;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const inFolder = (path, folder) => path === folder || path.startsWith(`${folder}/`);

// Dossiers qui contiennent ce chemin, du plus proche au plus lointain.
function ancestorsOf(path) {
  const out = [];
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) out.push(path.slice(0, i));
  return out;
}
function archiveStamp(date) {
  return `${formatDate(date)}:${pad2(date.getSeconds())}`;
}
function stampTime(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(text || ""));
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
}
// Texte d'une note sans en-tête ni bloc de code vide (« sommaire »). Un commentaire compte comme du texte.
function archiveText(raw) {
  return String(raw)
    .replace(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/, "")
    .replace(/^(```|~~~)[^\n]*\r?\n\s*\1[^\n]*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Ce qu'il faut savoir de chaque fichier et de chaque dossier pour décider. only : notes dont le texte est à lire.
async function archiveFacts(app, meta, now, only) {
  const env = createEnv(app, { fileMeta: meta, now });
  const files = [];
  for (const f of env.files) {
    const props = env.propsOf(f);
    const item = { path: f.path, note: f.extension === "md", mtime: f.stat ? f.stat.mtime : 0, ctime: f.stat ? f.stat.ctime : 0, state: props[STATE_PROP] };
    if (item.note) {
      item.json = meta.notesInJson && !keepsHeader(f.path, meta.excluded);
      // État écrit dans l'en-tête de la note : le module ne l'a pas écrit, c'est un choix fait à la main.
      const cache = env.cacheOf(f);
      item.inHeader = !isEmptyValue(cleanFrontmatter(cache && cache.frontmatter)[STATE_PROP]);
      item.text = null;
      if (!only || only.has(f.path)) {
        try {
          const raw = await app.vault.cachedRead(f);
          // Fichier pas encore téléchargé par la synchronisation : texte inconnu, jamais pris pour une note vide.
          item.text = !raw && f.stat && f.stat.size > 0 ? null : archiveText(raw);
        } catch (err) {}
      }
      item.filled = filledProps(props).filter((k) => !AUTO_PROPS.has(k)).length;
      const others = (o) => Object.keys(o || {}).filter((p) => p !== f.path).length;
      item.links = others(env.resolvedLinks[f.path]) + others(env.unresolvedLinks[f.path]) + (env.backlinks.get(f.path) || []).length;
    }
    files.push(item);
  }
  const all = app.vault.getAllLoadedFiles ? app.vault.getAllLoadedFiles() : [];
  const folders = all
    .filter((f) => describableFolder(f) && Array.isArray(f.children))
    .map((f) => ({ path: f.path, state: (env.folderProps.get(f.path) || {})[STATE_PROP], children: f.children.map((c) => c.path) }));
  return { files, folders };
}

// Décide quoi archiver et quoi remettre actif, sans rien écrire.
// releaseOnly : ne fait que remettre actif (après une modification dans le coffre).
function planArchives(facts, meta, now, releaseOnly) {
  const plan = { add: [], remove: [], kept: [] };
  const limit = new Date(now.getTime());
  limit.setMonth(limit.getMonth() - ARCHIVE_MONTHS);
  const markOf = (path) => (isPlainObject(meta.archives[path]) ? meta.archives[path] : null);
  const kindOf = (item) => {
    const mark = markOf(item.path);
    if (isArchivedValue(item.state)) return mark && mark.mode === "auto" && !item.inHeader ? "auto" : "manuel";
    return mark ? "actif" : "libre";
  };
  const folderKinds = new Map(facts.folders.map((d) => [d.path, kindOf(d)]));
  // Le dossier le plus proche archivé ou désarchivé à la main décide pour tout son contenu.
  const chosenAbove = (path) => {
    const a = ancestorsOf(path).find((d) => folderKinds.get(d) === "manuel" || folderKinds.get(d) === "actif");
    return a ? folderKinds.get(a) : null;
  };
  const never = (path) => INBOXES.some((name) => inFolder(rootless(path), name)) || keepsHeader(path, meta.excluded) || /\.json$/i.test(path);
  // « jamais », « categorie » (seulement une page de catégorie vide) ou « libre » (toutes les règles).
  const zoneOf = (f) => {
    if (never(f.path) || (f.note && !f.json) || chosenAbove(f.path) === "actif") return "jamais";
    if (!inFolder(rootless(f.path), DOMAINS)) return "libre";
    return f.note && f.path.split("/").length === 3 ? "categorie" : "jamais";
  };
  const blank = (f) => f.note && f.text === "" && f.filled === 0 && f.links === 0;

  // Notes au texte identique : la plus récemment modifiée reste, les autres sont des doublons.
  const copies = new Map();
  if (!releaseOnly) {
    const groups = new Map();
    for (const f of facts.files) {
      if (!f.note || !f.text || kindOf(f) === "manuel" || chosenAbove(f.path) === "manuel") continue;
      if (!groups.has(f.text)) groups.set(f.text, []);
      groups.get(f.text).push(f);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => b.mtime - a.mtime || b.links - a.links || comparePaths(a.path, b.path));
      for (const f of list.slice(1)) copies.set(f.path, list[0].path);
    }
  }

  const reasonOf = (f) => {
    const zone = zoneOf(f);
    if (zone === "jamais") return null;
    const settled = f.ctime > 0 && f.ctime < now.getTime() - EMPTY_DAYS * DAY_MS;
    if (zone === "categorie") return blank(f) && settled ? "categorie" : null;
    if (f.mtime > 0 && f.mtime < limit.getTime()) return "anciennete";
    if (blank(f) && settled) return "vide";
    return copies.has(f.path) ? "doublon" : null;
  };
  const paths = new Set(facts.files.map((f) => f.path));
  const stays = (f) => {
    if (reasonOf(f)) return true;
    const mark = markOf(f.path);
    const zone = zoneOf(f);
    // Dans Domaines, seule une page de catégorie vide peut être archivée.
    if (zone === "jamais" || (zone === "categorie" && mark.motif !== "categorie")) return false;
    // Texte pas encore connu : on attend avant de décider.
    if (f.note && f.text === null) return true;
    if (f.mtime >= stampTime(mark.le) + 1000) return false;
    if (mark.motif === "vide" || mark.motif === "categorie") return blank(f);
    if (mark.motif === "doublon") return paths.has(mark.copie_de);
    return true;
  };

  // État après la vérification : « archive », « actif », ou « vide » (dossier sans aucun fichier, ignoré).
  const after = new Map();
  for (const f of facts.files) {
    const kind = kindOf(f);
    let archived = kind === "manuel";
    if (kind === "auto") {
      archived = stays(f);
      if (!archived) plan.remove.push({ path: f.path, folder: false });
    } else if (kind === "libre" && !releaseOnly && chosenAbove(f.path) !== "manuel") {
      const motif = reasonOf(f);
      archived = !!motif;
      if (motif) plan.add.push(Object.assign({ path: f.path, folder: false, motif }, motif === "doublon" ? { copie_de: copies.get(f.path) } : {}));
    } else if (kind === "actif" && markOf(f.path).mode !== "actif") plan.kept.push(f.path);
    after.set(f.path, archived ? "archive" : "actif");
  }
  const depth = (p) => p.split("/").length;
  for (const d of facts.folders.slice().sort((a, b) => depth(b.path) - depth(a.path) || comparePaths(a.path, b.path))) {
    const kind = kindOf(d);
    const inside = d.children.map((c) => after.get(c) || "actif").filter((s) => s !== "vide");
    const full = inside.length > 0 && inside.every((s) => s === "archive");
    const allowed = !never(d.path) && !inFolder(rootless(d.path), DOMAINS) && chosenAbove(d.path) !== "actif";
    let archived = kind === "manuel";
    if (kind === "auto") {
      archived = full && allowed;
      if (!archived) plan.remove.push({ path: d.path, folder: true });
    } else if (kind === "libre" && full && allowed && !releaseOnly && chosenAbove(d.path) !== "manuel") {
      archived = true;
      plan.add.push({ path: d.path, folder: true, motif: "dossier" });
    } else if (kind === "actif" && markOf(d.path).mode !== "actif") plan.kept.push(d.path);
    after.set(d.path, archived ? "archive" : inside.length ? "actif" : "vide");
  }
  return plan;
}

// Fiche d'un fichier ou d'un dossier dans le JSON lu, créée vide au besoin.
function entryIn(data, path, folder) {
  const section = folder ? data.dossiers : data.fichiers;
  // Dossier rangé par erreur dans « fichiers » : son entrée passe dans « dossiers ».
  if (folder && !isPlainObject(section[path]) && isPlainObject(data.fichiers[path])) {
    section[path] = data.fichiers[path];
    delete data.fichiers[path];
  }
  if (!isPlainObject(section[path])) section[path] = {};
  return section[path];
}
function marksIn(data) {
  if (!isPlainObject(data[ARCHIVES_KEY])) {
    data[ARCHIVES_KEY] = {};
    data.description = META_DESCRIPTION;
  }
  return data[ARCHIVES_KEY];
}
// Retire une archive automatique : l'état d'avant revient, et une fiche créée pour l'archive disparaît.
function releaseIn(data, path, folder) {
  const marks = marksIn(data);
  const mark = marks[path];
  if (!isPlainObject(mark) || mark.mode !== "auto") return false;
  delete marks[path];
  const section = folder ? data.dossiers : data.fichiers;
  const entry = section[path];
  if (!isPlainObject(entry) || !isArchivedValue(entry[STATE_PROP])) return true;
  if (hasOwn(mark, "avant")) entry[STATE_PROP] = mark.avant;
  else delete entry[STATE_PROP];
  if (!Object.keys(entry).length) delete section[path];
  return true;
}

// ---------------------------------------------------------------------------
// Le module
// ---------------------------------------------------------------------------

class VaultIndexPlugin extends obsidian.Plugin {
  async onload() {
    this.timer = null;
    this.running = false;
    this.rerun = false;
    this.indexPath = INDEX_PATH;
    this.delayMs = DELAY_MS;
    try {
      const saved = await this.loadData();
      // Une vue par appareil : ordinateur et téléphone gardent chacun leur type de vue, tri, taille de cartes.
      const views = (saved && saved.viewStates) || {};
      const mine = views[DEVICE] || (saved && saved.viewState);
      this.savedViews = views;
      if (mine) this.viewState = Object.assign({}, mine, { open: null });
      // Ouverture automatique du panneau « Propriétés et rétroliens » : réglée par appareil.
      this.panneauAuto = Object.assign({ ordinateur: true, mobile: false }, (saved && saved.panneauAuto) || {});
      this.archivageAuto = !(saved && saved.archivageAuto === false);
    } catch (err) {}
    if (!this.panneauAuto) this.panneauAuto = { ordinateur: true, mobile: false };
    if (this.archivageAuto === undefined) this.archivageAuto = true;
    // Copie en mémoire de « Métadonnées des fichiers.json », pour répondre tout de suite aux autres modules.
    this.meta = { entries: {}, folders: {}, archives: {}, notesInJson: false, excluded: DEFAULT_EXCLUDED.slice() };
    this.metaLoaded = false;
    // Archives masquées à chaque ouverture d'Obsidian. archivedPaths : fichiers et dossiers archivés eux-mêmes.
    this.archivesShown = false;
    this.archivedPaths = new Set();
    this.explorers = new Map();
    this.lastArchiveCheck = 0;
    this.metaQueue = [];
    this.renames = [];
    this.deletedNotes = new Set();
    this.noteActions = new Map();
    this.busy = false;
    this.api = this.buildApi();
    this.registerMarkdownCodeBlockProcessor(BLOCK, (src, el, ctx) => {
      ctx.addChild(new IndexRender(el, this, ctx.sourcePath));
    });
    this.addCommand({
      id: "mettre-a-jour",
      name: "Mettre à jour l'index maintenant",
      callback: () => this.update({ manual: true })
    });

    // Panneau « Propriétés et rétroliens » pour les notes, les PDF, les images et les autres fichiers.
    this.lastDescribable = null;
    this.registerView(META_VIEW, (leaf) => new FileMetaView(leaf, this));
    this.addCommand({
      id: "proprietes-fichier",
      name: "Afficher les propriétés et rétroliens",
      callback: () => this.revealMetaPanel(true)
    });
    this.addCommand({
      id: "proprietes-fichier-auto",
      name: "Ouvrir automatiquement le panneau des propriétés sur les dossiers, PDF et images (activer ou désactiver)",
      callback: () => {
        this.panneauAuto[DEVICE] = !this.panneauAuto[DEVICE];
        this.saveSettings();
        new obsidian.Notice(this.panneauAuto[DEVICE] ? "Le panneau des propriétés s'ouvrira sur les dossiers, PDF et images." : "Le panneau des propriétés ne s'ouvrira plus tout seul.");
      }
    });
    this.addCommand({
      id: "proprietes-dossier",
      name: "Afficher les propriétés du dossier de la note ouverte",
      callback: () => {
        const active = this.app.workspace.getActiveFile();
        const folder = active ? active.parent : null;
        if (!describableFolder(folder)) {
          new obsidian.Notice("Ouvrez d'abord une note rangée dans un dossier.");
          return;
        }
        this.revealMetaPanel(true, folder);
      }
    });
    this.addCommand({
      id: "proprietes-vers-json",
      name: "Déplacer les propriétés des notes dans le JSON",
      callback: () => this.confirmMove(true)
    });
    this.addCommand({
      id: "proprietes-vers-notes",
      name: "Remettre les propriétés dans les notes",
      callback: () => this.confirmMove(false)
    });
    this.addCommand({
      id: "verifier-archives",
      name: "Vérifier les archives maintenant",
      callback: () => this.checkArchives({ manual: true })
    });
    this.addCommand({
      id: "afficher-archives",
      name: "Afficher ou masquer les archives",
      callback: () => this.showArchives()
    });
    this.addCommand({
      id: "retirer-archives",
      name: "Retirer toutes les archives automatiques et suspendre l'archivage",
      callback: () => this.clearArchives()
    });
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!describable(file) && !describableFolder(file) && !isNote(file)) return;
        menu.addItem((it) =>
          it
            .setTitle("Propriétés et rétroliens")
            .setIcon("tag")
            .onClick(() => {
              if (!describableFolder(file)) this.lastDescribable = file;
              this.revealMetaPanel(true, file);
            })
        );
      })
    );
    // En capture, comme le module « Graphe du coffre », qui retient certains clics de l'explorateur.
    this.registerDomEvent(document, "click", (e) => this.onExplorerClick(e), true);
    this.registerDomEvent(document, "keydown", () => (this.clickedFolder = null), true);
    this.app.workspace.onLayoutReady(() => {
      const vault = this.app.vault;
      const mc = this.app.metadataCache;
      // Un PDF ou une image déjà ouvert au démarrage est repéré tout de suite.
      const startFile = this.app.workspace.getActiveFile();
      if (describable(startFile) || isNote(startFile)) this.lastDescribable = startFile;
      for (const v of this.app.workspace.getLeavesOfType(META_VIEW).map((l) => l.view)) {
        if (v instanceof FileMetaView && this.lastDescribable) v.show(this.lastDescribable);
      }
      this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => this.onLeafChange(leaf)));
      this.registerEvent(this.app.workspace.on("file-open", () => this.onLeafChange(this.app.workspace.activeLeaf)));
      // Une note, un fichier ou un dossier qui change de nom ou de place garde ses propriétés, et les liens
      // des autres propriétés vers lui sont corrigés (Obsidian ne le fait que dans le texte des notes).
      this.registerEvent(
        vault.on("rename", (file, oldPath) => {
          if (describable(file) || isNote(file) || describableFolder(file)) this.queueRename(oldPath, file.path, file instanceof obsidian.TFolder);
        })
      );
      this.registerEvent(vault.on("delete", (file) => isNotePath(file && file.path) && this.deletedNotes.add(file.path)));
      const onMeta = (file) => {
        if (file && file.name === META_NAME) this.refreshMeta();
      };
      this.registerEvent(vault.on("modify", onMeta));
      this.registerEvent(vault.on("create", onMeta));
      this.refreshMeta().then(() => this.onLeafChange(this.app.workspace.activeLeaf));
      this.registerEvent(mc.on("changed", (file) => this.onFileEvent(file && file.path)));
      this.registerEvent(mc.on("resolved", () => this.schedule()));
      this.registerEvent(vault.on("create", (file) => this.onFileEvent(file && file.path)));
      this.registerEvent(vault.on("delete", (file) => this.onFileEvent(file && file.path)));
      this.registerEvent(vault.on("rename", (file, oldPath) => this.onFileEvent(file && file.path, oldPath)));
      this.registerEvent(
        vault.on("modify", (file) => {
          if (file && file.extension !== "md") this.onFileEvent(file.path);
        })
      );
      this.registerEvent(this.app.workspace.on("layout-change", () => this.setupExplorers()));
      this.setupExplorers();
      // À l'ouverture d'Obsidian, puis une fois par jour. Regardé chaque minute, pour tenir compte de la mise en veille.
      if (this.ownsArchives()) this.archiveTimer = window.setInterval(() => this.dailyArchives(), 60000);
      this.schedule();
    });
  }

  // Garde la vue choisie (type, tri, filtres, groupes) d'une session à l'autre.
  saveViewState() {
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      const v = Object.assign({}, this.viewState || {});
      delete v.open;
      this.savedViews = Object.assign({}, this.savedViews || {}, { [DEVICE]: v });
      this.saveSettings();
    }, 500);
  }

  saveSettings() {
    this.saveData({ viewStates: this.savedViews || {}, panneauAuto: this.panneauAuto, archivageAuto: this.archivageAuto }).catch((err) => console.error(LOG, err));
  }

  // --- Panneau « Propriétés et rétroliens » ---

  onLeafChange(leaf) {
    if (!leaf || !(leaf.view instanceof obsidian.FileView)) return;
    const file = leaf.view.file;
    if (isNote(file)) {
      this.lastDescribable = file;
      this.syncNoteAction(leaf.view);
      return;
    }
    if (!describable(file)) return;
    const changed = this.lastDescribable !== file;
    this.lastDescribable = file;
    if (changed && this.panneauAuto[DEVICE]) this.revealMetaPanel(false, file);
  }

  // Clic sur un dossier dans l'explorateur : ses propriétés s'affichent dans le panneau. La flèche qui déplie le
  // dossier, un renommage en cours et les clics avec une touche (sélection) gardent leur seul rôle.
  // Un clic sur un fichier remplace le dossier affiché, même si ce fichier était déjà ouvert.
  onExplorerClick(e) {
    this.clickedFolder = null;
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (e.target.closest(".nav-folder-collapse-indicator, .collapse-icon, [contenteditable='true']")) return;
    const title = e.target.closest(".nav-files-container .nav-folder-title");
    if (title) return this.showProps(title.getAttribute("data-path"));
    const item = e.target.closest(".nav-files-container .nav-file-title");
    const file = item ? this.app.vault.getAbstractFileByPath(item.getAttribute("data-path")) : null;
    if (!describable(file) && !isNote(file)) return;
    for (const leaf of this.app.workspace.getLeavesOfType(META_VIEW)) {
      if (leaf.view instanceof FileMetaView && leaf.view.file instanceof obsidian.TFolder) leaf.view.show(file);
    }
  }
  // Affiche les propriétés d'un dossier ou d'un fichier, sans prendre le curseur. Le panneau fermé s'ouvre
  // si l'ouverture automatique est active sur cet appareil.
  async showProps(path) {
    const target = this.app.vault.getAbstractFileByPath(path);
    if (!describableFolder(target) && !describable(target) && !isNote(target)) return;
    // Dossier choisi d'un clic : sa note du même nom, si elle s'ouvre, ne prend pas sa place dans le panneau.
    this.clickedFolder = describableFolder(target) ? target.path : null;
    if (this.panneauAuto[DEVICE] || this.app.workspace.getLeavesOfType(META_VIEW).length) await this.revealMetaPanel(false, target);
  }

  // Bouton en haut de la note qui ouvre le panneau, quand ses propriétés sont dans le JSON.
  syncNoteAction(view) {
    if (!obsidian.MarkdownView || !(view instanceof obsidian.MarkdownView) || !view.file) return;
    const wanted = this.notesInJson(view.file.path);
    const el = this.noteActions.get(view);
    if (wanted && !el) this.noteActions.set(view, view.addAction("tag", "Propriétés et rétroliens", () => this.revealMetaPanel(true, view.file)));
    else if (!wanted && el) {
      el.remove();
      this.noteActions.delete(view);
    }
  }

  async revealMetaPanel(focus, file) {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(META_VIEW)[0];
    if (!leaf) {
      leaf = ws.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: META_VIEW, active: false });
    }
    if (ws.rightSplit && ws.rightSplit.collapsed !== undefined && ws.rightSplit.collapsed) ws.rightSplit.expand();
    await ws.revealLeaf(leaf);
    if (typeof leaf.loadIfDeferred === "function") await leaf.loadIfDeferred();
    // Onglet resté vide (par exemple après désactivation du module) : on recrée le panneau.
    if (!(leaf.view instanceof FileMetaView)) {
      await leaf.setViewState({ type: META_VIEW, active: false });
      await ws.revealLeaf(leaf);
    }
    const view = leaf.view;
    const target = file || this.lastDescribable;
    if (view instanceof FileMetaView && target) view.show(target);
    if (focus) ws.setActiveLeaf(leaf, { focus: true });
  }

  // Le fichier « Métadonnées des fichiers.json » : dans « Ressources » de préférence, sinon le plus proche de la racine.
  metaFile() {
    const candidates = this.app.vault.getFiles().filter((f) => f.name === META_NAME);
    candidates.sort((a, b) => isDefaultMeta(b.path) - isDefaultMeta(a.path) || a.path.split("/").length - b.path.split("/").length || comparePaths(a.path, b.path));
    return candidates[0] || null;
  }

  // Contenu du fichier de métadonnées : { entries (notes et fichiers), folders (dossiers), notesInJson, excluded },
  // vide s'il n'existe pas, null s'il est illisible.
  async readMetaData() {
    const file = this.metaFile();
    if (!file) return splitMeta(this.app, {});
    try {
      const text = await this.app.vault.read(file);
      return splitMeta(this.app, text.trim() ? JSON.parse(text) : {});
    } catch (err) {
      return null;
    }
  }

  // Entrées des fichiers seulement (compatibilité).
  async readMetaEntries() {
    const data = await this.readMetaData();
    return data ? data.entries : null;
  }

  // Nombre de fiches connues : sert à refuser un fichier vidé par une synchronisation en cours.
  metaCount() {
    return Object.keys(this.meta.entries).length + Object.keys(this.meta.folders).length;
  }

  // Relit le JSON après un changement venu d'ailleurs. Illisible, absent ou soudain vide : on garde l'état connu.
  async refreshMeta() {
    const data = await this.readMetaData();
    if (data === null) {
      console.warn(LOG, `« ${META_NAME} » est illisible, dernières propriétés connues gardées.`);
      return;
    }
    if (this.metaCount() > 0 && Object.keys(data.entries).length + Object.keys(data.folders).length === 0) return;
    this.setMeta(data, true);
  }

  // Remplace l'état en mémoire et prévient les autres modules des chemins dont les propriétés ont changé.
  setMeta(next, fromDisk) {
    const before = this.meta;
    const initial = !!fromDisk && this.metaCount() === 0;
    this.meta = next;
    this.metaLoaded = true;
    if (before.notesInJson !== next.notesInJson) {
      this.app.workspace.getLeavesOfType("markdown").forEach((l) => this.syncNoteAction(l.view));
    }
    this.refreshArchives();
    const changed = [];
    for (const section of ["entries", "folders"]) {
      const a = before[section];
      const b = next[section];
      for (const p of new Set(Object.keys(a).concat(Object.keys(b)))) if (!sameValue(a[p], b[p])) changed.push(p);
    }
    if (changed.length) this.emit(PROPS_EVENT, changed, { initial });
  }

  emit(name, ...args) {
    const ws = this.app.workspace;
    if (typeof ws.trigger === "function") ws.trigger(name, ...args);
  }

  // Modifie le fichier : change(data) reçoit data.fichiers et data.dossiers, et renvoie false si rien n'a changé.
  // Les demandes faites en même temps sont réunies en une seule écriture. Le fichier est relu juste avant
  // d'écrire, et les chemins sont triés : deux appareils écrivent ainsi le même texte pour le même contenu.
  editFileMeta(change) {
    return new Promise((resolve, reject) => {
      this.metaQueue.push({ change, resolve, reject });
      if (this.metaFlushing) return;
      this.metaFlushing = true;
      Promise.resolve().then(() => this.flushMeta());
    });
  }

  async flushMeta() {
    while (this.metaQueue.length) {
      const jobs = this.metaQueue.splice(0);
      const failed = new Map();
      try {
        if (!this.metaLoaded) await this.refreshMeta();
        await this.writeMeta(jobs, failed);
        for (const j of jobs) {
          if (failed.has(j)) j.reject(failed.get(j));
          else j.resolve();
        }
      } catch (err) {
        for (const j of jobs) j.reject(err);
      }
    }
    this.metaFlushing = false;
  }

  async writeMeta(jobs, failed) {
    const vault = this.app.vault;
    const file = this.metaFile();
    const known = this.metaCount();
    let written = null;
    const run = (data) => {
      failed.clear();
      if (!isPlainObject(data.fichiers)) data.fichiers = {};
      if (!isPlainObject(data.dossiers)) data.dossiers = {};
      let touched = false;
      for (const j of jobs) {
        try {
          if (j.change(data) !== false) touched = true;
        } catch (err) {
          failed.set(j, err);
        }
      }
      if (!touched) return false;
      data.fichiers = sortKeys(data.fichiers);
      data.dossiers = sortKeys(data.dossiers);
      if (isPlainObject(data[ARCHIVES_KEY])) data[ARCHIVES_KEY] = sortKeys(data[ARCHIVES_KEY]);
      written = data;
      return true;
    };
    if (!file) {
      if (known > 0) throw new Error(`« ${META_NAME} » est introuvable pour le moment. Réessayez après la synchronisation.`);
      const data = { description: META_DESCRIPTION, fichiers: {}, dossiers: {} };
      if (!run(data)) return;
      const folder = rootFolder(this.app, RESOURCES);
      await vault.create(folder ? `${folder.path}/${META_NAME}` : META_NAME, jsonText(data));
    } else {
      await vault.process(file, (text) => {
        written = null;
        if (!text.trim() && known > 0) throw new Error(`« ${META_NAME} » est vide pour le moment. Réessayez après la synchronisation.`);
        const data = text.trim() ? JSON.parse(text) : { description: META_DESCRIPTION };
        if (!isPlainObject(data)) throw new Error(`« ${META_NAME} » n'a pas la forme attendue.`);
        return run(data) ? jsonText(data) : text;
      });
    }
    if (written) this.setMeta(splitMeta(this.app, written));
  }

  // --- Propriétés des notes ---

  // Vrai si les propriétés de cette note s'écrivent dans le JSON, faux si elles s'écrivent dans son en-tête.
  notesInJson(path) {
    return this.meta.notesInJson && !keepsHeader(path, this.meta.excluded);
  }
  // Propriétés de la note (ou du fichier) écrites dans le JSON.
  jsonProps(path) {
    const e = this.meta.entries[path];
    return isPlainObject(e) ? e : {};
  }
  // Propriétés écrites dans l'en-tête de la note.
  headerProps(file) {
    const cache = isNotePath(file.path) ? this.app.metadataCache.getFileCache(file) : null;
    return cleanFrontmatter(cache && cache.frontmatter);
  }
  // Les deux réunies : pendant la transition, une note peut encore avoir un en-tête.
  propsOf(file) {
    return JSON.parse(JSON.stringify(mergeProps(this.jsonProps(file.path), this.headerProps(file))));
  }

  // Modifie les propriétés d'une note là où elles sont écrites. change(props) modifie l'objet reçu.
  async editNoteProps(file, change) {
    if (!this.metaLoaded) await this.refreshMeta();
    if (!this.notesInJson(file.path)) {
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        change(fm);
      });
      return;
    }
    // En-tête ajouté depuis par un autre outil : il passe d'abord dans le JSON.
    if (Object.keys(this.headerProps(file)).length) {
      const r = await this.moveHeaders([file]);
      if (r.erreurs.length) throw new Error(r.erreurs[0].raison);
    }
    await this.editFileMeta((data) => {
      const entry = isPlainObject(data.fichiers[file.path]) ? data.fichiers[file.path] : {};
      const before = JSON.stringify(entry);
      change(entry);
      if (JSON.stringify(entry) === before) return false;
      data.fichiers[file.path] = entry;
    });
  }

  // Appelé par le modèle « Ressource » (Templater) à la création d'une note. Les champs vides et la date du jour
  // vont dans le JSON et le texte renvoyé est vide. Tant que les propriétés sont dans les notes, renvoie l'en-tête.
  async nouvelleNote(path) {
    if (!this.metaLoaded) await this.refreshMeta();
    const props = emptyEntry();
    props["créé"] = formatDate(new Date()).slice(0, 10);
    if (!this.notesInJson(path)) {
      const line = (k) => `${k}:${Array.isArray(props[k]) ? " []" : props[k] === null ? "" : ` "${props[k]}"`}\n`;
      return `---\n${Object.keys(props).map(line).join("")}---\n`;
    }
    const reused = this.deletedNotes.has(path);
    await this.editFileMeta((data) => {
      if (reused && isPlainObject(data[ARCHIVES_KEY])) delete data[ARCHIVES_KEY][path];
      // Les propriétés déjà données à la note sont gardées, sauf celles d'une note supprimée du même nom.
      const before = !reused && isPlainObject(data.fichiers[path]) ? data.fichiers[path] : {};
      const entry = Object.assign({}, before);
      for (const k of Object.keys(props)) if (!Object.prototype.hasOwnProperty.call(entry, k)) entry[k] = props[k];
      if (!reused && sameValue(entry, before)) return false;
      data.fichiers[path] = entry;
    });
    this.deletedNotes.delete(path);
    return "";
  }

  // Crée une note avec des propriétés, écrites au bon endroit. Templater y ajoute ensuite le modèle « Ressource ».
  async createNote(path, props) {
    if (!this.metaLoaded) await this.refreshMeta();
    if (!this.notesInJson(path)) return this.app.vault.create(path, `---\n${obsidian.stringifyYaml(props)}---\n`);
    await this.editFileMeta((data) => {
      data.fichiers[path] = props;
      if (isPlainObject(data[ARCHIVES_KEY])) delete data[ARCHIVES_KEY][path];
    });
    this.deletedNotes.delete(path);
    return this.app.vault.create(path, "");
  }

  // Accès aux propriétés pour les autres modules : app.plugins.plugins["index-coffre"].api
  buildApi() {
    const plugin = this;
    return {
      version: 1,
      evenement: PROPS_EVENT,
      // Archives : affichées ou masquées partout à la fois (explorateur et graphe).
      archives: {
        evenement: ARCHIVES_EVENT,
        get affichees() {
          return plugin.archivesShown;
        },
        afficher: (on) => plugin.showArchives(on),
        estArchive: (path) => plugin.isArchived(path),
        estMasque: (path) => plugin.isHidden(path)
      },
      // Vrai pendant le déplacement des propriétés : les autres modules ne doivent rien écrire.
      get occupe() {
        return plugin.busy;
      },
      dansJson: (path) => plugin.notesInJson(path),
      dansLeJson: (path) => plugin.jsonProps(path),
      connue: (path) => Object.prototype.hasOwnProperty.call(plugin.meta.entries, path),
      lire: (file) => plugin.propsOf(file),
      // Affiche les propriétés d'un dossier ou d'un fichier dans le panneau de droite.
      montrer: (path) => plugin.showProps(path),
      modifier: (file, change) => plugin.editNoteProps(file, change),
      creer: (path, props) => plugin.createNote(path, props),
      // Note dupliquée : la copie reçoit les mêmes propriétés.
      copier: (from, to) =>
        plugin.editFileMeta((data) => {
          if (!isPlainObject(data.fichiers[from])) return false;
          data.fichiers[to] = JSON.parse(JSON.stringify(data.fichiers[from]));
          // La copie d'une archive est une note active.
          if (isArchivedValue(data.fichiers[to][STATE_PROP])) delete data.fichiers[to][STATE_PROP];
        }),
      // Notes fusionnées : les liens des propriétés vers « from » mènent à « to ».
      rediriger: (list) => plugin.renameMeta(list.map((r) => ({ oldPath: r.from, newPath: r.to, folder: false, linksOnly: true })))
    };
  }

  // --- Archives ---

  // Seul l'ordinateur archive : sur téléphone, les dates de modification sont celles de la synchronisation.
  ownsArchives() {
    return !(obsidian.Platform && obsidian.Platform.isMobile);
  }
  stateOf(target) {
    if (target instanceof obsidian.TFolder) return (this.meta.folders[target.path] || {})[STATE_PROP];
    return isNote(target) ? this.propsOf(target)[STATE_PROP] : this.jsonProps(target.path)[STATE_PROP];
  }
  // Archivé lui-même, ou rangé dans un dossier archivé.
  isArchived(path) {
    return this.archivedPaths.has(path) || ancestorsOf(path).some((p) => this.archivedPaths.has(p));
  }
  isHidden(path) {
    return !this.archivesShown && this.isArchived(path);
  }
  // Relit la liste des archives. L'explorateur et le graphe ne sont redessinés que si elle a changé.
  refreshArchives() {
    const next = new Set();
    for (const [p, props] of Object.entries(this.meta.entries)) if (isPlainObject(props) && isArchivedValue(props[STATE_PROP])) next.add(p);
    for (const [p, props] of Object.entries(this.meta.folders)) if (isPlainObject(props) && isArchivedValue(props[STATE_PROP])) next.add(p);
    // Note qui a encore un en-tête : ses propriétés l'emportent sur le JSON.
    for (const f of this.app.vault.getMarkdownFiles()) {
      const state = this.headerProps(f)[STATE_PROP];
      if (isEmptyValue(state)) continue;
      if (isArchivedValue(state)) next.add(f.path);
      else next.delete(f.path);
    }
    const before = this.archivedPaths;
    this.archivedPaths = next;
    if (next.size !== before.size || [...next].some((p) => !before.has(p))) this.redrawArchives();
  }
  showArchives(on) {
    const next = on === undefined ? !this.archivesShown : !!on;
    if (next === this.archivesShown) return;
    this.archivesShown = next;
    this.redrawArchives();
  }
  redrawArchives() {
    for (const [view, x] of this.explorers) {
      this.syncArchiveButton(x.button);
      if (typeof view.requestSort === "function") view.requestSort();
    }
    this.emit(ARCHIVES_EVENT);
  }
  syncArchiveButton(button) {
    if (!button) return;
    const label = this.archivesShown ? "Masquer les archives" : "Afficher les archives";
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(this.archivesShown));
    button.classList.toggle("is-active", this.archivesShown);
  }

  // Explorateur de fichiers : bouton dans la barre du haut, et archives retirées de la liste qu'Obsidian affiche.
  setupExplorers() {
    const plugin = this;
    const views = this.app.workspace.getLeavesOfType("file-explorer").map((l) => l.view);
    for (const view of [...this.explorers.keys()]) if (!views.includes(view)) this.explorers.delete(view);
    for (const view of views) {
      if (!view || this.explorers.has(view) || typeof view.getSortedFolderItems !== "function") continue;
      const sorted = view.getSortedFolderItems;
      const reveal = view.revealInFolder;
      const x = {
        list(...args) {
          return plugin.shownItems(sorted.apply(this, args));
        },
        // « Révéler dans l'explorateur » sur une archive masquée : les archives s'affichent.
        reveal(file, ...rest) {
          if (file && plugin.isHidden(file.path)) {
            plugin.showArchives(true);
            if (typeof this.sort === "function") this.sort();
          }
          return reveal.call(this, file, ...rest);
        },
        button: null
      };
      view.getSortedFolderItems = x.list;
      if (typeof reveal === "function") view.revealInFolder = x.reveal;
      if (view.headerDom && typeof view.headerDom.addNavButton === "function") {
        x.button = view.headerDom.addNavButton("archive", "Afficher les archives", () => this.showArchives());
        this.syncArchiveButton(x.button);
      }
      this.explorers.set(view, x);
      if (typeof view.requestSort === "function") view.requestSort();
    }
  }
  shownItems(items) {
    return items.filter((item) => {
      const archived = !!item.file && this.isArchived(item.file.path);
      if (item.selfEl) item.selfEl.classList.toggle("index-coffre-archive", archived);
      return !archived || this.archivesShown;
    });
  }
  restoreExplorers() {
    for (const [view, x] of this.explorers) {
      // archivedPaths est vide : la liste repasse complète et les marques d'archive sont retirées.
      if (typeof view.sort === "function") view.sort();
      if (view.getSortedFolderItems === x.list) delete view.getSortedFolderItems;
      if (view.revealInFolder === x.reveal) delete view.revealInFolder;
      if (x.button) x.button.remove();
    }
    this.explorers.clear();
  }

  dailyArchives() {
    if (!this.archivageAuto || Date.now() - this.lastArchiveCheck < DAY_MS) return;
    this.checkArchives().catch((err) => console.error(LOG, err));
  }
  // Vrai quand Obsidian a relu les liens de toutes les notes : avant, une page peut paraître reliée à rien.
  linksReady() {
    const known = this.app.metadataCache.resolvedLinks || {};
    const notes = this.app.vault.getMarkdownFiles();
    // Une note illisible (1 % au plus) ne bloque pas l'archivage.
    return notes.filter((f) => !hasOwn(known, f.path)).length * 100 <= notes.length;
  }
  // Archive ce qui doit l'être et remet actif ce qui a été modifié. Renvoie le détail, ou null si rien n'a pu être vérifié.
  async checkArchives(options) {
    const manual = !!(options && options.manual);
    const fail = (why) => {
      if (manual) new obsidian.Notice(`Archives non vérifiées : ${why}`);
      return null;
    };
    if (!this.ownsArchives()) return fail("l'archivage automatique se fait sur l'ordinateur.");
    if (this.archiving) return fail("une vérification est déjà en cours.");
    if (this.busy || !this.metaLoaded || !this.metaCount() || !this.isVaultReady() || !this.linksReady()) return fail("le coffre n'est pas encore prêt, réessayez dans une minute.");
    this.archiving = true;
    try {
      if (manual && !this.archivageAuto) {
        this.archivageAuto = true;
        this.saveSettings();
      }
      const plan = await this.runArchives(false);
      this.lastArchiveCheck = Date.now();
      const n = plan.add.length;
      const m = plan.remove.length;
      if (manual) new obsidian.Notice(n || m ? `Archives vérifiées : ${n} ${n > 1 ? "éléments archivés" : "élément archivé"}, ${m} ${m > 1 ? "remis actifs" : "remis actif"}.` : "Archives vérifiées : rien à changer.");
      return plan;
    } catch (err) {
      console.error(LOG, err);
      return fail(err && err.message ? err.message : String(err));
    } finally {
      this.archiving = false;
    }
  }
  // Remet actif tout de suite ce qui a été modifié depuis son archivage.
  async releaseArchives() {
    if (!this.ownsArchives() || !this.archivageAuto || this.archiving || this.busy || !this.metaLoaded || !this.isVaultReady() || !this.linksReady()) return;
    if (!Object.values(this.meta.archives).some((m) => isPlainObject(m) && m.mode === "auto")) return;
    this.archiving = true;
    try {
      await this.runArchives(true);
    } catch (err) {
      console.error(LOG, err);
    } finally {
      this.archiving = false;
    }
  }
  async runArchives(releaseOnly) {
    const now = new Date();
    const only = releaseOnly ? new Set(Object.keys(this.meta.archives).filter((p) => (this.meta.archives[p] || {}).mode === "auto")) : null;
    const plan = planArchives(await archiveFacts(this.app, this.meta, now, only), this.meta, now, releaseOnly);
    if (!plan.add.length && !plan.remove.length && !plan.kept.length) return plan;
    const le = archiveStamp(now);
    await this.editFileMeta((data) => {
      const marks = marksIn(data);
      for (const a of plan.add) {
        const entry = entryIn(data, a.path, a.folder);
        if (isArchivedValue(entry[STATE_PROP])) continue;
        const mark = { mode: "auto", le, motif: a.motif };
        if (a.copie_de) mark.copie_de = a.copie_de;
        if (hasOwn(entry, STATE_PROP)) mark.avant = entry[STATE_PROP];
        entry[STATE_PROP] = ARCHIVED;
        marks[a.path] = mark;
      }
      for (const r of plan.remove) releaseIn(data, r.path, r.folder);
      // État changé par un autre outil : c'est un choix, il est respecté.
      for (const p of plan.kept) marks[p] = { mode: "actif", le };
    });
    return plan;
  }

  // Change l'état à la main. value undefined = retirer la propriété.
  async setState(target, value) {
    if (!this.metaLoaded) await this.refreshMeta();
    const path = target.path;
    const folder = target instanceof obsidian.TFolder;
    const before = this.stateOf(target);
    const on = isArchivedValue(value);
    const was = isArchivedValue(before);
    const put = (props) => {
      if (value === undefined) delete props[STATE_PROP];
      else props[STATE_PROP] = value;
    };
    const inHeader = isNote(target) && (!this.notesInJson(path) || Object.keys(this.headerProps(target)).length > 0);
    if (inHeader) await this.editNoteProps(target, put);
    if (!inHeader || on || was) {
      await this.editFileMeta((data) => {
        if (!inHeader) {
          const fresh = folder && !isPlainObject(data.dossiers[path]) && !isPlainObject(data.fichiers[path]);
          put(entryIn(data, path, folder));
          if (fresh) data.dossiers[path] = Object.assign(emptyEntry(), data.dossiers[path]);
          // Fiche créée seulement pour l'archive : elle disparaît avec elle.
          const section = folder ? data.dossiers : data.fichiers;
          if (value === undefined && !Object.keys(section[path]).length) delete section[path];
        }
        if (!on && !was) return;
        const marks = marksIn(data);
        const le = archiveStamp(new Date());
        const old = marks[path];
        if (on) marks[path] = Object.assign({ mode: "manuel", le }, was && isPlainObject(old) && hasOwn(old, "avant") ? { avant: old.avant } : !was && before !== undefined ? { avant: before } : {});
        else {
          marks[path] = { mode: "actif", le };
          // Dossier désarchivé : ce qui avait été archivé tout seul dedans revient avec lui.
          if (folder) {
            for (const p of Object.keys(marks)) if (p.startsWith(`${path}/`)) releaseIn(data, p, this.app.vault.getAbstractFileByPath(p) instanceof obsidian.TFolder);
          }
        }
      });
    }
    this.refreshArchives();
    if (was && !on) await this.releaseArchives();
  }
  // Désarchive à la main : l'état d'avant l'archivage revient.
  unarchive(target) {
    const mark = this.meta.archives[target.path];
    return this.setState(target, isPlainObject(mark) && hasOwn(mark, "avant") ? mark.avant : undefined);
  }
  // Retour arrière complet : plus aucune archive automatique, et plus de vérification jusqu'à la prochaine demande.
  async clearArchives() {
    this.archivageAuto = false;
    this.saveSettings();
    let n = 0;
    try {
      await this.editFileMeta((data) => {
        n = 0;
        for (const p of Object.keys(marksIn(data))) if (releaseIn(data, p, isFolder(this.app, p))) n++;
        if (!n) return false;
      });
      new obsidian.Notice(`${n} archives automatiques retirées. « Vérifier les archives maintenant » relance l'archivage.`, 10000);
    } catch (err) {
      console.error(LOG, err);
      new obsidian.Notice(`Archives non retirées : ${err && err.message ? err.message : err}`);
    }
    return n;
  }

  // --- Déplacer les propriétés des notes dans le JSON, et retour ---

  // Date d'origine gardée : la note n'apparaît pas comme modifiée aujourd'hui.
  sameDates(file) {
    return file.stat ? { ctime: file.stat.ctime, mtime: file.stat.mtime } : undefined;
  }

  headersFile() {
    return this.app.vault.getFiles().filter((f) => f.name === HEADERS_NAME).sort((a, b) => a.path.split("/").length - b.path.split("/").length || comparePaths(a.path, b.path))[0] || null;
  }
  async readHeaders() {
    const file = this.headersFile();
    if (!file) return {};
    const data = JSON.parse(await this.app.vault.read(file));
    return isPlainObject(data.entetes) ? data.entetes : {};
  }
  async editHeaders(change) {
    const file = this.headersFile();
    const run = (data) => {
      if (!isPlainObject(data.entetes)) data.entetes = {};
      if (change(data.entetes) === false) return null;
      data.entetes = sortKeys(data.entetes);
      return jsonText(data);
    };
    if (file) {
      await this.app.vault.process(file, (text) => run(JSON.parse(text)) || text);
      return;
    }
    const text = run({ description: "En-têtes d'origine des notes, au caractère près, gardés par le module « Index du coffre » avant de déplacer les propriétés dans « Métadonnées des fichiers.json ». Ils servent à la commande « Remettre les propriétés dans les notes ». Ce ne sont pas les propriétés à jour." });
    const meta = this.metaFile();
    const resources = rootFolder(this.app, RESOURCES);
    const folder = meta ? folderOf(meta.path) : resources ? resources.path : "";
    if (text) await this.app.vault.create(folder ? `${folder}/${HEADERS_NAME}` : HEADERS_NAME, text);
  }

  // Déplace l'en-tête de ces notes dans le JSON. Rien n'est retiré d'une note avant d'avoir relu sa copie.
  // options.activer : les propriétés de toutes les notes s'écrivent désormais dans le JSON.
  async moveHeaders(files, options) {
    const vault = this.app.vault;
    const report = { lues: 0, deplacees: [], proprietes: 0, remplies: 0, sansEnTete: 0, vides: [], exclues: [], erreurs: [] };
    const fail = (path, err) => report.erreurs.push({ chemin: path, raison: err && err.message ? String(err.message).split("\n")[0] : String(err) });
    const work = [];
    for (const file of files) {
      if (file.path === INDEX_PATH) continue;
      report.lues++;
      try {
        const text = await vault.read(file);
        const head = splitHeader(text);
        if (!head) {
          report.sansEnTete++;
          continue;
        }
        if (keepsHeader(file.path, this.meta.excluded)) {
          report.exclues.push(file.path);
          continue;
        }
        const props = parseHeader(head.yaml);
        if (!Object.keys(props).length) {
          report.vides.push(file.path);
          continue;
        }
        if (splitHeader(head.body)) throw new Error("le texte de la note commence lui aussi par un en-tête");
        work.push({ file, path: file.path, raw: head.raw, body: head.body, props });
      } catch (err) {
        fail(file.path, err);
      }
    }

    // 1. En-têtes d'origine mis à l'abri, puis relus.
    if (work.length) {
      await this.editHeaders((all) => {
        for (const w of work) all[w.path] = w.body === "" ? { entete: w.raw, corps_vide: true } : { entete: w.raw };
      });
      const saved = await this.readHeaders();
      if (work.some((w) => !saved[w.path] || saved[w.path].entete !== w.raw)) throw new Error("la copie des en-têtes d'origine est incomplète, aucune note n'a été modifiée");
    }

    // 2. Propriétés copiées dans le JSON, puis relues.
    const expected = new Map();
    if (work.length || (options && options.activer)) {
      await this.editFileMeta((data) => {
        for (const w of work) {
          const merged = mergeProps(isPlainObject(data.fichiers[w.path]) ? data.fichiers[w.path] : {}, w.props);
          data.fichiers[w.path] = merged;
          expected.set(w.path, JSON.parse(JSON.stringify(merged)));
        }
        if (options && options.activer) {
          // Réglages en tête du fichier, avant les longues listes de fiches.
          const { fichiers, dossiers } = data;
          delete data.fichiers;
          delete data.dossiers;
          data.description = META_DESCRIPTION;
          data[NOTES_KEY] = NOTES_JSON;
          if (!Array.isArray(data[EXCLUDED_KEY])) data[EXCLUDED_KEY] = DEFAULT_EXCLUDED.slice();
          Object.assign(data, { fichiers, dossiers });
        }
      });
    }
    const check = await this.readMetaData();
    if (!check) throw new Error(`« ${META_NAME} » est illisible, aucune note n'a été modifiée`);

    // 3. En-tête retiré, note par note.
    for (const w of work) {
      try {
        if (!sameValue(check.entries[w.path], expected.get(w.path))) throw new Error("la copie dans le JSON est incomplète");
        let after = null;
        await vault.process(
          w.file,
          (text) => {
            if (!text.startsWith(w.raw)) throw new Error("la note a changé pendant l'opération");
            // Un fichier vide serait pris par Templater pour une nouvelle note : on y laisse un retour à la ligne.
            after = text.slice(w.raw.length) || "\n";
            return after;
          },
          this.sameDates(w.file)
        );
        if ((await vault.read(w.file)) !== after) throw new Error("la note relue ne correspond pas");
        report.deplacees.push(w.path);
        report.proprietes += Object.keys(w.props).length;
        report.remplies += filledProps(w.props).length;
      } catch (err) {
        fail(w.path, err);
      }
    }
    return report;
  }

  // Remet les propriétés du JSON en tête des notes. Une note dont les propriétés n'ont pas changé depuis
  // retrouve son en-tête d'origine, au caractère près.
  async restoreHeaders() {
    const vault = this.app.vault;
    const report = { remises: [], identiques: 0, reecrites: [], absentes: [], erreurs: [] };
    const data = await this.readMetaData();
    if (!data) throw new Error(`« ${META_NAME} » est illisible, aucune note n'a été modifiée`);
    const saved = await this.readHeaders();
    const files = [];
    for (const path of Object.keys(data.entries).filter(isNotePath)) {
      const file = vault.getAbstractFileByPath(path);
      if (!(file instanceof obsidian.TFile)) {
        report.absentes.push(path);
        continue;
      }
      try {
        const text = await vault.read(file);
        const head = splitHeader(text);
        const props = mergeProps(data.entries[path], head ? parseHeader(head.yaml) : {});
        const kept = isPlainObject(saved[path]) && typeof saved[path].entete === "string" ? saved[path] : null;
        const origin = kept ? splitHeader(kept.entete) : null;
        const same = !!origin && sameValue(parseHeader(origin.yaml), props);
        let body = head ? head.body : text;
        if (body === "\n" && (!kept || kept.corps_vide)) body = "";
        let header = same ? kept.entete : Object.keys(props).length ? `---\n${obsidian.stringifyYaml(props)}---\n` : "";
        if (header && body && !header.endsWith("\n")) header += "\n";
        await vault.process(
          file,
          (now) => {
            if (now !== text) throw new Error("la note a changé pendant l'opération");
            return header + body;
          },
          this.sameDates(file)
        );
        const back = splitHeader(await vault.read(file));
        if (!sameValue(back ? parseHeader(back.yaml) : {}, props)) throw new Error("les propriétés relues ne correspondent pas");
        report.remises.push(path);
        if (same) report.identiques++;
        else report.reecrites.push(path);
        if (Object.keys(props).length) files.push(file);
      } catch (err) {
        report.erreurs.push({ chemin: path, raison: err && err.message ? String(err.message).split("\n")[0] : String(err) });
      }
    }
    // Les fiches ne sont retirées du JSON qu'une fois les en-têtes relus par Obsidian : à aucun moment
    // une note ne paraît sans propriétés aux autres modules.
    await this.waitForHeaders(files);
    const done = new Set(report.remises);
    await this.editFileMeta((d) => {
      for (const p of done) delete d.fichiers[p];
      delete d[NOTES_KEY];
    });
    return report;
  }

  async waitForHeaders(files) {
    for (let i = 0; i < 300; i++) {
      if (files.every((f) => Object.keys(this.headerProps(f)).length > 0)) return;
      await new Promise((r) => window.setTimeout(r, 100));
    }
    throw new Error("Obsidian n'a pas fini de relire les en-têtes. Les propriétés sont dans les notes et encore dans le JSON : relancez la commande.");
  }

  // Modules qui doivent savoir lire le JSON avant le déplacement. Une version plus ancienne prendrait
  // le retrait d'un en-tête pour un retrait de liens.
  outdatedModules() {
    const need = { "liaisons-reciproques": "0.2.0", "proprietes-domaines": "0.2.0", "selection-multiple": "0.4.0", "graphe-coffre": "0.16.0" };
    const plugins = (this.app.plugins && this.app.plugins.plugins) || {};
    const older = (a, b) => {
      const x = String(a).split(".").map(Number);
      const y = b.split(".").map(Number);
      for (let i = 0; i < 3; i++) if ((x[i] || 0) !== y[i]) return (x[i] || 0) < y[i];
      return false;
    };
    return Object.keys(need).filter((id) => plugins[id] && plugins[id].manifest && older(plugins[id].manifest.version, need[id])).map((id) => `${plugins[id].manifest.name} (${need[id]} attendue)`);
  }

  confirmMove(toJson) {
    const old = toJson ? this.outdatedModules() : [];
    if (old.length) {
      new obsidian.Notice(`Mettez d'abord à jour ces modules : ${old.join(", ")}.`, 10000);
      return;
    }
    const modal = new obsidian.Modal(this.app);
    modal.titleEl.setText(toJson ? "Déplacer les propriétés des notes dans le JSON ?" : "Remettre les propriétés dans les notes ?");
    modal.contentEl.createEl("p", {
      text: toJson
        ? "Les propriétés écrites en tête des notes passent dans « Métadonnées des fichiers.json ». Le texte des notes ne change pas. La commande « Remettre les propriétés dans les notes » permet de revenir en arrière."
        : "Les propriétés gardées dans « Métadonnées des fichiers.json » reviennent en tête des notes. Le texte des notes ne change pas."
    });
    const bar = modal.contentEl.createDiv({ cls: "modal-button-container" });
    const ok = bar.createEl("button", { cls: "mod-cta", text: toJson ? "Déplacer" : "Remettre" });
    const no = bar.createEl("button", { text: "Annuler" });
    no.addEventListener("click", () => modal.close());
    ok.addEventListener("click", () => {
      modal.close();
      this.runMove(toJson);
    });
    modal.open();
  }

  // Exécute le déplacement (ou le retour), puis écrit un rapport chiffré dans la boîte de réception.
  async runMove(toJson) {
    if (this.busy) return null;
    const notice = new obsidian.Notice(toJson ? "Déplacement des propriétés dans le JSON…" : "Retour des propriétés dans les notes…", 0);
    this.busy = true;
    try {
      const report = toJson ? await this.moveHeaders(this.app.vault.getMarkdownFiles(), { activer: true }) : await this.restoreHeaders();
      this.busy = false;
      this.emit("index-coffre:fin-deplacement");
      const path = await this.writeReport(toJson, report);
      const n = (toJson ? report.deplacees : report.remises).length;
      new obsidian.Notice(`${n} notes traitées, ${report.erreurs.length} en erreur. Rapport : ${path}`, 10000);
      this.schedule();
      return Object.assign(report, { rapport: path });
    } catch (err) {
      console.error(LOG, err);
      new obsidian.Notice(`Opération arrêtée : ${err && err.message ? err.message : err}`, 0);
      return null;
    } finally {
      this.busy = false;
      if (notice.hide) notice.hide();
    }
  }

  async writeReport(toJson, r) {
    const now = new Date();
    const lines = [];
    const table = (rows) => lines.push("| Élément | Nombre |", "|---|---|", ...rows.map(([a, b]) => `| ${a} | ${b} |`), "");
    const list = (title, items) => {
      if (items.length) lines.push(`## ${title}`, "", ...items.map((x) => (typeof x === "string" ? `- ${x}` : `- ${x.chemin} : ${x.raison}`)), "");
    };
    if (toJson) {
      lines.push(`Les propriétés des notes ont été déplacées dans « ${META_NAME} » le ${formatDate(now)}.`, "");
      table([
        ["Notes lues", r.lues],
        ["Notes déplacées", r.deplacees.length],
        ["Propriétés copiées", r.proprietes],
        ["Dont propriétés remplies", r.remplies],
        ["Notes sans en-tête", r.sansEnTete],
        ["En-têtes vides laissés tels quels", r.vides.length],
        ["Notes exclues, qui gardent leur en-tête", r.exclues.length],
        ["Erreurs, notes laissées telles quelles", r.erreurs.length]
      ]);
      list("Erreurs", r.erreurs);
      list("Notes exclues", r.exclues);
      list("En-têtes vides", r.vides);
    } else {
      lines.push(`Les propriétés ont été remises en tête des notes le ${formatDate(now)}.`, "");
      table([
        ["Notes remises", r.remises.length],
        ["Dont en-tête d'origine au caractère près", r.identiques],
        ["Dont en-tête réécrit, propriétés modifiées depuis", r.reecrites.length],
        ["Fiches sans note, gardées dans le JSON", r.absentes.length],
        ["Erreurs", r.erreurs.length]
      ]);
      list("Erreurs", r.erreurs);
      list("En-têtes réécrits", r.reecrites);
      list("Fiches sans note", r.absentes);
    }
    const vault = this.app.vault;
    const base = `Rapport - Propriétés ${toJson ? "dans le JSON" : "remises dans les notes"} ${formatDate(now).replace(":", "h")}`;
    const inbox = rootFolder(this.app, ...INBOXES);
    const folder = inbox ? `${inbox.path}/` : "";
    let path = `${folder}${base}.md`;
    for (let i = 2; vault.getAbstractFileByPath(path); i++) path = `${folder}${base} (${i}).md`;
    await vault.create(path, `${lines.join("\n").trimEnd()}\n`);
    return path;
  }

  // Propriété d'une note, d'un fichier (dans « fichiers ») ou d'un dossier (dans « dossiers »). value undefined = supprimer.
  setMetaProp(target, prop, value) {
    if (prop === STATE_PROP) return this.setState(target, value);
    if (isNote(target)) {
      return this.editNoteProps(target, (props) => {
        if (value === undefined) delete props[prop];
        else props[prop] = value;
      });
    }
    const isDir = target instanceof obsidian.TFolder;
    const path = target.path;
    return this.editFileMeta((data) => {
      const section = isDir ? data.dossiers : data.fichiers;
      let entry = isPlainObject(section[path]) ? section[path] : null;
      // Dossier rangé par erreur dans « fichiers » : son entrée passe dans « dossiers ».
      if (isDir && !entry && isPlainObject(data.fichiers[path])) entry = data.fichiers[path];
      if (isDir) delete data.fichiers[path];
      if (!entry) entry = emptyEntry();
      if (value === undefined) delete entry[prop];
      else entry[prop] = value;
      section[path] = entry;
    });
  }

  // Fichier ou dossier renommé ou déplacé : ses propriétés suivent (avec celles de tout le contenu d'un dossier),
  // et les liens des autres propriétés vers lui sont corrigés.
  moveFileMeta(oldPath, newPath) {
    return this.renameMeta([{ oldPath, newPath, folder: false }]);
  }
  moveFolderMeta(oldPath, newPath) {
    return this.renameMeta([{ oldPath, newPath, folder: true }]);
  }

  // Renommer un dossier envoie un événement par fichier : ils sont réunis en une seule écriture.
  queueRename(oldPath, newPath, folder) {
    this.renames.push({ oldPath, newPath, folder });
    if (this.renameTimer) window.clearTimeout(this.renameTimer);
    this.renameTimer = window.setTimeout(() => {
      this.renameTimer = null;
      this.renameMeta(this.renames.splice(0)).catch((err) => console.error(LOG, err));
    }, 150);
  }

  async renameMeta(list) {
    const mc = this.app.metadataCache;
    const moveKeys = (section, r) => {
      let moved = false;
      for (const p of Object.keys(section)) {
        const np = p === r.oldPath ? r.newPath : r.folder && p.startsWith(`${r.oldPath}/`) ? r.newPath + p.slice(r.oldPath.length) : null;
        if (np === null || np === p) continue;
        section[np] = section[p];
        delete section[p];
        moved = true;
      }
      return moved;
    };
    await this.editFileMeta((d) => {
      let changed = false;
      const marks = isPlainObject(d[ARCHIVES_KEY]) ? d[ARCHIVES_KEY] : {};
      for (const r of list) {
        if (!r.linksOnly) {
          if (moveKeys(marks, r)) changed = true;
          for (const m of Object.values(marks)) {
            const from = isPlainObject(m) ? m.copie_de : null;
            if (!from || !(from === r.oldPath || (r.folder && from.startsWith(`${r.oldPath}/`)))) continue;
            m.copie_de = r.newPath + from.slice(r.oldPath.length);
            changed = true;
          }
        }
        for (const section of [d.fichiers, d.dossiers]) {
          if (!r.linksOnly && moveKeys(section, r)) changed = true;
          for (const p of Object.keys(section)) {
            const next = renameInValue(section[p], r.oldPath, r.newPath, r.folder, (lp) => {
              const dest = mc.getFirstLinkpathDest(lp, p);
              return !dest || (r.linksOnly && dest.path === r.oldPath);
            });
            if (sameValue(next, section[p])) continue;
            section[p] = next;
            changed = true;
          }
        }
      }
      if (!changed) return false;
    });
    const moves = list.filter((r) => !r.linksOnly);
    if (moves.length && this.headersFile()) {
      await this.editHeaders((all) => {
        let changed = false;
        for (const r of moves) if (moveKeys(all, r)) changed = true;
        if (!changed) return false;
      });
    }
  }

  // Notes, fichiers et dossiers décrits qui pointent vers ce fichier.
  backlinksOf(path, data) {
    const mc = this.app.metadataCache;
    const out = new Set();
    for (const [src, targets] of Object.entries(mc.resolvedLinks || {})) {
      if (src === path || src === JSON_PATH || src === INDEX_PATH) continue;
      if (targets && targets[path]) out.add(src);
    }
    const described = data ? Object.entries(data.entries || {}).concat(Object.entries(data.folders || {})) : [];
    for (const [src, props] of described) {
      if (src === path) continue;
      for (const lp of linksInValue(props)) {
        const dest = mc.getFirstLinkpathDest(lp, src);
        if (dest && dest.path === path) out.add(src);
      }
    }
    return [...out].sort(comparePaths);
  }

  // Valeurs déjà données à une propriété dans tout le coffre, une par nom affiché, avec le nombre d'emplois.
  // Un lien qui ne mène plus à rien n'est pas proposé. list : la propriété contient une liste.
  knownValues(prop, data, from) {
    const mc = this.app.metadataCache;
    const out = new Map();
    for (const props of this.describedProps(data)) {
      const list = Array.isArray(props[prop]);
      for (const value of list ? props[prop] : [props[prop]]) {
        if (isEmptyValue(value) || typeof value === "object") continue;
        if (linksInValue(value).some((lp) => !mc.getFirstLinkpathDest(lp, from || ""))) continue;
        const label = propCell(value).trim();
        const known = out.get(nameKey(label));
        if (known) known.count++;
        else if (label) out.set(nameKey(label), { label, value, count: 1, list });
      }
    }
    return [...out.values()];
  }
  // Noms des propriétés déjà utilisées dans le coffre.
  knownProps(data) {
    const out = new Map();
    for (const props of this.describedProps(data)) for (const k of Object.keys(props)) out.set(k, (out.get(k) || 0) + 1);
    return [...out].map(([label, count]) => ({ label, value: label, count }));
  }
  // Propriétés des notes, des fichiers et des dossiers. Celles des en-têtes comptent tant qu'elles n'ont pas été déplacées.
  describedProps(data) {
    const headers = data.notesInJson ? [] : this.app.vault.getMarkdownFiles().map((f) => this.headerProps(f));
    return Object.values(data.folders).concat(Object.values(data.entries), headers).filter(isPlainObject);
  }

  // Dossier des pages d'un domaine, par exemple « 02 Domaines/Format ».
  domainFolder(dossier) {
    const domains = rootFolder(this.app, DOMAINS);
    const folder = domains ? this.app.vault.getAbstractFileByPath(`${domains.path}/${dossier}`) : null;
    return folder instanceof obsidian.TFolder ? folder : null;
  }
  domainPages(dossier) {
    const folder = this.domainFolder(dossier);
    if (!folder) return [];
    return folder.children.filter((c) => c instanceof obsidian.TFile && c.extension === "md").sort((a, b) => comparePaths(nameKey(a.basename), nameKey(b.basename)));
  }

  // Lien vers la page du domaine, créée si besoin (comme le module « Propriétés de domaine » pour les notes).
  async domainLink(dossier, name) {
    if (/^\[\[.+\]\]$/.test(name)) return name;
    const folder = this.domainFolder(dossier);
    if (!folder) return name;
    let page = this.domainPages(dossier).find((p) => nameKey(p.basename) === nameKey(name));
    if (!page) {
      if (name.startsWith(".") || /[\\/:#^\[\]|?*"<>]/.test(name)) throw new Error("caractère interdit dans un nom de page");
      page = await this.createNote(`${folder.path}/${name}.md`, { type: dossier.toLowerCase() });
      new obsidian.Notice(`Page créée : ${dossier} / ${name}`);
    }
    return `[[${page.path.replace(/\.md$/, "")}|${page.basename}]]`;
  }

  onunload() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    if (this.renameTimer) {
      window.clearTimeout(this.renameTimer);
      this.renameTimer = null;
      this.renameMeta(this.renames.splice(0)).catch((err) => console.error(LOG, err));
    }
    for (const el of this.noteActions.values()) el.remove();
    this.noteActions.clear();
    if (this.archiveTimer) window.clearInterval(this.archiveTimer);
    this.archiveTimer = null;
    this.archivedPaths = new Set();
    this.restoreExplorers();
    // Plus d'accès pour les autres modules : le graphe montre tout et retire son bouton.
    this.api = null;
    this.emit(ARCHIVES_EVENT);
  }

  onFileEvent(path, oldPath) {
    // Les deux fichiers de l'index ne sont jamais indexés : pas de boucle.
    const own = (p) => p === INDEX_PATH || p === JSON_PATH;
    if (own(path) && (oldPath === undefined || own(oldPath))) return;
    this.schedule();
  }

  schedule() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.update({ manual: false });
    }, this.delayMs);
  }

  isVaultReady() {
    const plugins = this.app.plugins && this.app.plugins.plugins;
    const dv = plugins && plugins["drive-view"];
    if (dv) {
      if (dv.mounter && typeof dv.mounter.isMounted === "function" && !dv.mounter.isMounted()) return false;
      if (dv.currentSyncState === "indexing") return false;
    }
    return true;
  }

  async update(options) {
    const manual = !!(options && options.manual);
    if (this.running) {
      this.rerun = true;
      return false;
    }
    if (this.busy) {
      this.schedule();
      return false;
    }
    if (!this.isVaultReady()) {
      if (manual) new obsidian.Notice("Index du coffre : le coffre n'est pas encore prêt, nouvel essai dans quelques secondes.");
      this.schedule();
      return false;
    }
    this.running = true;
    try {
      const now = new Date();
      // Une archive modifiée depuis redevient active avant l'écriture de l'index.
      await this.releaseArchives();
      const data = await buildIndexData(this.app, { indexPath: this.indexPath, now });
      if (data.notes.length === 0) {
        if (manual) new obsidian.Notice("Index du coffre : aucune note trouvée, index non écrit.");
        return false;
      }
      const written = await this.writeFile(JSON_PATH, jsonText(buildJson(data, now)), (a, b) => withoutDate(a) === withoutDate(b));
      await this.writeFile(INDEX_PATH, VIEWER_CONTENT, (a, b) => a === b);
      if (manual) new obsidian.Notice(written ? "Index du coffre mis à jour." : "Index du coffre déjà à jour.");
      return written;
    } catch (err) {
      console.error(LOG, err);
      if (manual) new obsidian.Notice(`Index du coffre : erreur, ${err && err.message ? err.message : err}`);
      return false;
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        this.schedule();
      }
    }
  }

  // Écrit le fichier seulement si son contenu a changé (same(actuel, nouveau) === false).
  async writeFile(path, content, same) {
    const vault = this.app.vault;
    const existing = vault.getAbstractFileByPath(path);
    if (existing instanceof obsidian.TFile) {
      const current = await vault.read(existing);
      if (same(current, content)) return false;
      await vault.modify(existing, content);
      return true;
    }
    if (existing) throw new Error(`« ${path} » existe déjà et n'est pas un fichier`);
    await vault.create(path, content);
    return true;
  }
}

module.exports = VaultIndexPlugin;
module.exports.default = VaultIndexPlugin;
module.exports.__internals = { bodyOf, summaryOf, filledProps, buildRows, sortValue, dateLabel, INDEX_PATH, JSON_PATH, createEnv, buildIndexData, buildJson, withoutDate, evaluateBase, mergeProps, splitHeader, renameInValue, planArchives, archiveText, matchValues, folderOfView, isFolderNote, META_NAME, HEADERS_NAME };
