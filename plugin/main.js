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
    if (file.path === env.indexPath || file.path === JSON_PATH) continue;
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
  const otherFiles = env.files
    .filter((f) => f.extension !== "md" && f.extension !== "base")
    .map((f) => ({ path: f.path, name: f.basename, extension: f.extension }))
    .sort((a, b) => comparePaths(a.path, b.path));
  return { notes: collectNotes(app, env), bases: await collectBases(app, env), otherFiles, fileCount: env.files.length };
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

const FORMATS = {
  gdoc: "Google Doc", gsheet: "Google Sheet", gslides: "Google Slides", gform: "Google Form", gdraw: "Google Drawing",
  pdf: "PDF", png: "Image", jpg: "Image", jpeg: "Image", gif: "Image", webp: "Image", svg: "Image", heic: "Image",
  canvas: "Canvas", mp4: "Vidéo", mov: "Vidéo", webm: "Vidéo", mp3: "Audio", m4a: "Audio", wav: "Audio", json: "JSON"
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
  for (const n of data.notes) {
    for (const l of n.missingLinks) {
      if (!missing.has(l)) missing.set(l, []);
      missing.get(l).push(n.path);
    }
  }
  const props = (p) => {
    const out = {};
    for (const k of Object.keys(p || {})) out[k] = plainValue(p[k]);
    return out;
  };
  return {
    description:
      "Index du coffre Obsidian de Nathan, généré automatiquement par le module « Index du coffre ». Chemins depuis la racine du coffre. Liens sortants et rétroliens résolus par Obsidian. Pour une vue de Base, tous_les_fichiers = true signifie qu'elle n'a aucun filtre et contient tous les fichiers du coffre.",
    mis_a_jour: formatDate(now),
    totaux: { notes: data.notes.length, autres_fichiers: data.otherFiles.length, bases: data.bases.length },
    notes: data.notes.map((n) => ({
      chemin: n.path,
      titre: n.title,
      dossier: folderOf(n.path),
      proprietes: props(n.properties),
      tags: n.tags,
      liens_sortants: n.links,
      liens_absents: n.missingLinks,
      retroliens: n.backlinks
    })),
    autres_fichiers: data.otherFiles.map((f) => ({ chemin: f.path, nom: f.name, dossier: folderOf(f.path), format: formatOf(f.extension) })),
    liens_absents: [...missing.entries()].sort((a, b) => comparePaths(a[0], b[0])).map(([lien, cite]) => ({ lien, cite_dans: cite })),
    bases: data.bases.map((b) => {
      const base = { chemin: b.path, nom: b.name, filtres: b.filters || "" };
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
  };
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
const VIEWER_CONTENT = `# Index du coffre\n\n> Affichage du fichier « ${JSON_PATH} », tenu à jour automatiquement par le module « Index du coffre ». Ne pas modifier à la main.\n\n\`\`\`${BLOCK}\n\`\`\`\n`;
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

class IndexRender extends obsidian.MarkdownRenderChild {
  constructor(el, plugin, sourcePath) {
    super(el);
    this.plugin = plugin;
    this.sourcePath = sourcePath;
  }
  onload() {
    const vault = this.plugin.app.vault;
    const onChange = (f) => {
      if (f && f.path === JSON_PATH) this.render();
    };
    this.registerEvent(vault.on("modify", onChange));
    this.registerEvent(vault.on("create", onChange));
    this.render();
  }
  link(parent, path) {
    const app = this.plugin.app;
    const a = parent.createEl("a", { cls: "internal-link", text: labelOf(path), href: path });
    a.setAttr("data-href", path);
    a.addEventListener("click", (e) => {
      e.preventDefault();
      app.workspace.openLinkText(path, this.sourcePath, obsidian.Keymap.isModEvent(e));
    });
    return a;
  }
  links(parent, paths) {
    (paths || []).forEach((p, i) => {
      if (i > 0) parent.appendText(", ");
      this.link(parent, p);
    });
  }
  table(parent, headers, rows) {
    const wrap = parent.createDiv({ cls: "index-coffre-scroll" });
    const t = wrap.createEl("table", { cls: "index-coffre-table" });
    const hr = t.createEl("thead").createEl("tr");
    headers.forEach((h) => hr.createEl("th", { text: h }));
    const body = t.createEl("tbody");
    for (const row of rows) {
      const tr = body.createEl("tr");
      for (const cell of row) {
        const td = tr.createEl("td");
        if (typeof cell === "function") cell(td);
        else if (cell !== null && cell !== undefined) td.setText(String(cell));
      }
    }
  }
  async render() {
    const el = this.containerEl;
    const vault = this.plugin.app.vault;
    el.empty();
    el.addClass("index-coffre");
    const file = vault.getAbstractFileByPath(JSON_PATH);
    if (!(file instanceof obsidian.TFile)) {
      el.createEl("p", { text: `« ${JSON_PATH} » n'existe pas encore. Lance la commande « Mettre à jour l'index maintenant ».` });
      return;
    }
    let d;
    try {
      d = JSON.parse(await vault.read(file));
    } catch (err) {
      el.createEl("p", { text: `Impossible de lire « ${JSON_PATH} » : ${err && err.message ? err.message : err}` });
      return;
    }
    const t = d.totaux || {};
    el.createEl("p", { cls: "index-coffre-meta", text: `Mis à jour : ${d.mis_a_jour || "?"} · ${t.notes || 0} notes · ${t.autres_fichiers || 0} autres fichiers · ${t.bases || 0} bases` });

    // Notes
    const notes = d.notes || [];
    const core = new Set(["type", "statut", "resume", "résumé"]);
    const hasOther = notes.some((n) => Object.keys(n.proprietes || {}).some((k) => !core.has(k)));
    el.createEl("h2", { text: `Notes (${notes.length})` });
    const headers = ["Note", "Dossier", "Type", "Statut", "Tags", "Résumé"];
    if (hasOther) headers.push("Autres propriétés");
    headers.push("Liens sortants", "Rétroliens");
    this.table(el, headers, notes.map((n) => {
      const p = n.proprietes || {};
      const row = [
        (td) => this.link(td, n.chemin),
        folderLabel(n.dossier),
        propText(p.type),
        propText(p.statut),
        (n.tags || []).join(", "),
        propText(p.resume !== undefined ? p.resume : p["résumé"])
      ];
      if (hasOther) row.push(Object.keys(p).filter((k) => !core.has(k)).map((k) => `${k}: ${propText(p[k])}`).join(", "));
      row.push((td) => this.links(td, n.liens_sortants), (td) => this.links(td, n.retroliens));
      return row;
    }));

    // Autres fichiers
    const others = d.autres_fichiers || [];
    el.createEl("h2", { text: `Autres fichiers (${others.length})` });
    this.table(el, ["Fichier", "Dossier", "Format"], others.map((f) => [(td) => this.link(td, f.chemin), folderLabel(f.dossier), f.format]));

    // Liens absents
    const missing = d.liens_absents || [];
    el.createEl("h2", { text: `Liens absents (${missing.length})` });
    this.table(el, ["Lien", "Cité dans"], missing.length ? missing.map((m) => [m.lien, (td) => this.links(td, m.cite_dans)]) : [["(aucun)", ""]]);

    // Bases
    const bases = d.bases || [];
    el.createEl("h2", { text: `Bases (${bases.length})` });
    const rows = [];
    for (const b of bases) {
      const baseCell = (td) => this.link(td, b.chemin);
      if (b.erreur || b.non_calcule) {
        rows.push([baseCell, "", "", b.filtres || "Aucun", b.erreur ? `Base illisible : ${b.erreur}` : `Non calculé : ${b.non_calcule}`]);
        continue;
      }
      for (const v of b.vues || []) {
        const filters = [b.filtres, v.filtres].filter(Boolean).join(" && ") || "Aucun";
        let files;
        if (v.non_calcule) files = `Non calculé : ${v.non_calcule}`;
        else if (v.tous_les_fichiers) files = `Tous les fichiers du coffre (${v.nombre})`;
        else files = (td) => {
          td.appendText(`${v.nombre} : `);
          this.links(td, v.fichiers);
        };
        rows.push([baseCell, v.nom, VIEW_TYPES[v.affichage] || v.affichage, filters, files]);
      }
    }
    this.table(el, ["Base", "Vue", "Affichage", "Filtres", "Fichiers"], rows);
  }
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
    this.registerMarkdownCodeBlockProcessor(BLOCK, (src, el, ctx) => {
      ctx.addChild(new IndexRender(el, this, ctx.sourcePath));
    });
    this.addCommand({
      id: "mettre-a-jour",
      name: "Mettre à jour l'index maintenant",
      callback: () => this.update({ manual: true })
    });
    this.app.workspace.onLayoutReady(() => {
      const vault = this.app.vault;
      const mc = this.app.metadataCache;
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
      this.schedule();
    });
  }

  onunload() {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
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
      const written = await this.writeFile(JSON_PATH, jsonText(buildJson(data, now)), (a, b) => withoutDate(a) === withoutDate(b));
      await this.writeFile(INDEX_PATH, VIEWER_CONTENT, (a, b) => a.includes("```" + BLOCK));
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
module.exports.__internals = { INDEX_PATH, JSON_PATH, createEnv, buildIndexData, buildJson, withoutDate, evaluateBase };
