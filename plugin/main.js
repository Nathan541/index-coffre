/*
 * Index du coffre : module Obsidian qui tient à jour un fichier Markdown à la racine du coffre.
 *
 * Pour chaque note : chemin, titre, propriétés, tags, liens sortants et rétroliens.
 * Pour chaque Base (.base) : nom, filtres et notes qui correspondent, vue par vue.
 *
 * Le fichier est fait pour être lu par une IA (par exemple Claude avec son connecteur Google Drive).
 * Les valeurs sont écrites en code (entre accents graves) : Obsidian n'y voit ni liens ni tags,
 * donc l'index ne modifie pas le graphe ni les rétroliens du coffre.
 *
 * Fonctionne sur ordinateur et sur mobile : seulement l'API d'Obsidian, rien de Node ni d'Electron.
 */
"use strict";

const obsidian = require("obsidian");

const LOG = "[Index du coffre]";
const INDEX_PATH = "Index du coffre.md";
const DELAY_MS = 5000;
const DATE_LINE_PREFIX = "Mis à jour : ";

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
        return (env.backlinks.get(file.path) || []).map((p) => new FileRef(env.fileAt(p)));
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

// Données lues dans Obsidian, communes à toutes les notes et toutes les Bases.
function createEnv(app, options) {
  const opts = options || {};
  const indexPath = opts.indexPath || INDEX_PATH;
  const mc = app.metadataCache;
  const resolvedLinks = {};
  const unresolvedLinks = {};
  for (const [src, targets] of Object.entries(mc.resolvedLinks || {})) {
    if (src === indexPath) continue;
    resolvedLinks[src] = {};
    for (const [dst, n] of Object.entries(targets || {})) if (dst !== indexPath) resolvedLinks[src][dst] = n;
  }
  for (const [src, targets] of Object.entries(mc.unresolvedLinks || {})) {
    if (src === indexPath) continue;
    unresolvedLinks[src] = Object.assign({}, targets);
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

  const files = app.vault.getFiles().filter((f) => f.path !== indexPath);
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
        const cache = env.cacheOf(file);
        propsCache.set(file.path, cleanFrontmatter(cache && cache.frontmatter));
      }
      return propsCache.get(file.path);
    },
    tagsOf(file) {
      if (!tagsCache.has(file.path)) {
        const cache = env.cacheOf(file);
        let tags = cache ? obsidian.getAllTags(cache) || [] : [];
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

function collectNotes(app, env) {
  const notes = [];
  for (const file of app.vault.getMarkdownFiles()) {
    if (file.path === env.indexPath) continue;
    const resolved = Object.keys(env.resolvedLinks[file.path] || {}).filter((p) => p !== file.path).sort(comparePaths);
    const missing = Object.keys(env.unresolvedLinks[file.path] || {}).sort(comparePaths);
    notes.push({
      path: file.path,
      title: file.basename,
      properties: env.propsOf(file),
      tags: env.tagsOf(file),
      links: resolved,
      missingLinks: missing,
      backlinks: env.backlinks.get(file.path) || []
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
    const base = { path: file.path, name: file.basename, error: null, filters: "", views: [], unsupported: null };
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
  const env = createEnv(app, options);
  return { notes: collectNotes(app, env), bases: await collectBases(app, env), fileCount: env.files.length };
}

// ---------------------------------------------------------------------------
// Rendu Markdown
// ---------------------------------------------------------------------------

// Texte en code Markdown, quel que soit son contenu : Obsidian n'y lit ni lien ni tag.
function code(text) {
  const s = String(text).replace(/\r?\n/g, " ");
  const runs = s.match(/`+/g) || [];
  const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
  const fence = "`".repeat(longest + 1);
  const pad = s.startsWith("`") || s.endsWith("`") || s === "" ? " " : "";
  return `${fence}${pad}${s}${pad}${fence}`;
}

function propertyText(key, value) {
  let v;
  try {
    v = JSON.stringify(value, (k, x) => (x instanceof Date ? x.toISOString() : x));
  } catch (err) {
    v = String(value);
  }
  return code(`${key}: ${v === undefined ? "null" : v}`);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}
function formatDate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function renderIndex(data, now) {
  const lines = [];
  lines.push("# Index du coffre", "");
  lines.push("> Fichier généré automatiquement par le module « Index du coffre ». Ne pas le modifier à la main : il est réécrit à chaque changement dans le coffre.", "");
  lines.push(`${DATE_LINE_PREFIX}${formatDate(now)}`);
  lines.push(`Contenu : ${data.notes.length} notes, ${data.bases.length} bases.`, "");
  lines.push("## Comment lire cet index", "");
  lines.push("- Chaque note a une section `###` qui porte son chemin depuis la racine du coffre.");
  lines.push("- Les valeurs sont écrites en code. Les liens et rétroliens sont donnés par le chemin du fichier visé.");
  lines.push("- « Liens absents » : liens vers des notes qui n'existent pas encore.");
  lines.push("- Une ligne qui manque signifie que la liste est vide (pas de propriétés, pas de tags, etc.).");
  lines.push("- Pour chaque Base : ses filtres, puis pour chaque vue ses propres filtres et les fichiers qui correspondent aux deux.");
  lines.push("");
  lines.push(`## Notes (${data.notes.length})`, "");
  for (const note of data.notes) {
    lines.push(`### ${code(note.path)}`);
    lines.push(`- Titre : ${code(note.title)}`);
    const props = Object.keys(note.properties);
    if (props.length > 0) lines.push(`- Propriétés : ${props.map((k) => propertyText(k, note.properties[k])).join(", ")}`);
    if (note.tags.length > 0) lines.push(`- Tags : ${note.tags.map(code).join(", ")}`);
    if (note.links.length > 0) lines.push(`- Liens sortants : ${note.links.map(code).join(", ")}`);
    if (note.missingLinks.length > 0) lines.push(`- Liens absents : ${note.missingLinks.map(code).join(", ")}`);
    if (note.backlinks.length > 0) lines.push(`- Rétroliens : ${note.backlinks.map(code).join(", ")}`);
    lines.push("");
  }
  lines.push(`## Bases (${data.bases.length})`, "");
  if (data.bases.length === 0) lines.push("Aucune base dans le coffre.", "");
  for (const base of data.bases) {
    lines.push(`### ${code(base.path)}`);
    lines.push(`- Nom : ${code(base.name)}`);
    if (base.error) {
      lines.push(`- Base illisible : ${code(base.error)}`, "");
      continue;
    }
    lines.push(`- Filtres de la base : ${base.filters ? code(base.filters) : "aucun"}`);
    if (base.unsupported) {
      lines.push(`- Notes correspondantes : non calculées, filtre non pris en charge par ce module (${code(base.unsupported)}).`, "");
      continue;
    }
    for (const view of base.views) {
      const label = view.name ? `Vue ${code(view.name)}${view.type ? ` (${view.type})` : ""}` : "Résultat";
      const filters = view.filters ? `filtres ${code(view.filters)}` : "sans filtre propre";
      if (view.unsupported) {
        lines.push(`- ${label}, ${filters} : non calculé, filtre non pris en charge (${code(view.unsupported)}).`);
      } else {
        lines.push(`- ${label}, ${filters} : ${view.matches.length} fichiers${view.matches.length ? ` : ${view.matches.map(code).join(", ")}` : "."}`);
      }
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

// Contenu sans la ligne de date : sert à ne réécrire le fichier que si quelque chose a changé.
function withoutDateLine(text) {
  return String(text)
    .split("\n")
    .filter((l) => !l.startsWith(DATE_LINE_PREFIX))
    .join("\n");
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
    this.addCommand({
      id: "mettre-a-jour",
      name: "Mettre à jour l'index maintenant",
      callback: () => this.update({ manual: true })
    });
    this.app.workspace.onLayoutReady(() => {
      const vault = this.app.vault;
      const mc = this.app.metadataCache;
      // Notes : après la relecture de leur contenu par Obsidian.
      this.registerEvent(mc.on("changed", (file) => this.onFileEvent(file && file.path)));
      this.registerEvent(mc.on("resolved", () => this.schedule()));
      this.registerEvent(vault.on("create", (file) => this.onFileEvent(file && file.path)));
      this.registerEvent(vault.on("delete", (file) => this.onFileEvent(file && file.path)));
      this.registerEvent(vault.on("rename", (file, oldPath) => this.onFileEvent(file && file.path, oldPath)));
      // Bases et autres fichiers : Obsidian ne les relit pas dans son cache.
      this.registerEvent(
        vault.on("modify", (file) => {
          if (file && file.extension !== "md") this.onFileEvent(file.path);
        })
      );
      this.schedule();
    });
  }

  onunload() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  onFileEvent(path, oldPath) {
    // L'index lui-même n'est jamais indexé : pas de boucle.
    if (path === this.indexPath && (oldPath === undefined || oldPath === this.indexPath)) return;
    this.schedule();
  }

  schedule() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.update({ manual: false });
    }, this.delayMs);
  }

  // Avec Drive View, attendre que le coffre soit monté et listé : sinon l'index serait vide.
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
    if (!this.isVaultReady()) {
      if (manual) new obsidian.Notice("Index du coffre : le coffre n'est pas encore prêt, nouvel essai dans quelques secondes.");
      this.schedule();
      return false;
    }
    this.running = true;
    try {
      const now = new Date();
      const data = await buildIndexData(this.app, { indexPath: this.indexPath, now });
      if (data.notes.length === 0) {
        if (manual) new obsidian.Notice("Index du coffre : aucune note trouvée, index non écrit.");
        return false;
      }
      const content = renderIndex(data, now);
      const written = await this.writeIndex(content);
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

  async writeIndex(content) {
    const vault = this.app.vault;
    const existing = vault.getAbstractFileByPath(this.indexPath);
    if (existing instanceof obsidian.TFile) {
      const current = await vault.read(existing);
      if (withoutDateLine(current) === withoutDateLine(content)) return false;
      await vault.modify(existing, content);
      return true;
    }
    if (existing) throw new Error(`« ${this.indexPath} » existe déjà et n'est pas un fichier`);
    await vault.create(this.indexPath, content);
    return true;
  }
}

module.exports = VaultIndexPlugin;
module.exports.default = VaultIndexPlugin;
module.exports.__internals = {
  INDEX_PATH,
  DATE_LINE_PREFIX,
  UnsupportedError,
  EvalError,
  tokenize,
  parseExpression,
  Evaluator,
  FileRef,
  LinkRef,
  createEnv,
  evalFilterTree,
  evaluateBase,
  filterToText,
  buildIndexData,
  renderIndex,
  withoutDateLine,
  code,
  parseDuration,
  parseDate
};
