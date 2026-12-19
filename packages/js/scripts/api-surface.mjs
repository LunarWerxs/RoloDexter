// Renders the published TypeScript API surface as text for scripts/api_snapshot.py.
//
// WHY: the npm package's exports can drift (a removed method, a re-shaped
// option interface, a renamed CanonicalField member) without any test
// noticing, because the tests exercise behavior, not shape. This walks the
// three package entry points with the TypeScript 7.1 sync API checker, straight
// from src/ (no build needed), and prints one JSON document on stdout:
//
//   { "modules": { "<module>": { "<export>": { "text", "refs", "members" } } },
//     "types":   { "<local declaration>": { "text", "refs", "members" } } }
//
// "text" is the export's declaration as a reader sees it, "members" its
// public members one line each, and "refs" identifiers a const's initializer
// reaches that its declared type hides (CanonicalField's member values live
// in CANONICAL_FIELD_MEMBERS, not in the CanonicalFieldEnum type). The Python
// driver hashes, diffs and writes the goldens, so both languages share one
// verdict logic.
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  isClassDeclaration,
  isEnumDeclaration,
  isFunctionLike,
  isIdentifier,
  isInterfaceDeclaration,
  isPropertyAssignment,
  isPropertyDeclaration,
  isTypeAliasDeclaration,
  isVariableDeclaration,
  isVariableStatement,
} from "typescript/ast/is";
import { getCombinedModifierFlags } from "typescript/ast/utils";
import {
  API,
  ModifierFlags,
  SignatureKind,
  SymbolFlags,
  TypeFormatFlags,
} from "typescript/sync";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR_LOWER = `${path.join(PACKAGE_ROOT, "src").replace(/\\/g, "/").toLowerCase()}/`;

// package.json "exports" subpath -> the Python module it mirrors, so the two
// halves of the snapshot line up name for name.
const ENTRIES = {
  rolodexter: "public.ts",
  "rolodexter.core": "core.ts",
  "rolodexter.i18n": "i18n.ts",
};

const FLAGS = TypeFormatFlags.NoTruncation;
// The package version is a string literal type; every release would read as
// an API change. Its shape (a string) is the API, its value is not.
const VERSION_EXPORTS = new Set(["__version__", "version"]);
const MAX_INITIALIZER_CHARS = 160;

const api = new API();

function isLocalPath(fileName) {
  return fileName.replace(/\\/g, "/").toLowerCase().startsWith(SRC_DIR_LOWER);
}

// A type printed without an enclosing scope can come out as
// import("<absolute path>").Name; the path is machine-specific, the name is not.
function clean(text) {
  return text.replace(/import\("[^"]*"\)\./g, "").replace(/\s+/g, " ").trim();
}

function sortedObject(entries) {
  return Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function main() {
  const configPath = path.join(PACKAGE_ROOT, "tsconfig.json");
  const parsed = api.parseConfigFile(configPath);
  if (parsed.errors?.length) {
    throw new Error(parsed.errors.map((e) => e.messageText).join("\n"));
  }
  const roots = Object.values(ENTRIES).map((file) => path.join(PACKAGE_ROOT, "src", file));
  const program = api.createProgram(roots, { ...parsed.options, noEmit: true });
  const checker = program.getProject().checker;

  function print(node) {
    return clean(api.printer.printNode(node, { removeComments: true }));
  }

  function typeText(type) {
    return clean(checker.typeToString(type, undefined, FLAGS));
  }

  function signatureText(signature) {
    return clean(checker.signatureToString(signature, undefined, FLAGS));
  }

  function resolveDecl(handle) {
    return handle ? handle.resolve() : undefined;
  }

  function isHiddenMember(symbol) {
    const name = symbol.name;
    if (name.startsWith("_") || name.startsWith("#") || name === "prototype") return true;
    // Tuple indices (__all__[3]) shift whenever a name is added; the tuple's
    // own type text already lists every element in order.
    if (/^\d+$/.test(name)) return true;
    if (checker.getJsDocTagsOfSymbol(symbol).some((tag) => tag.name === "internal")) {
      return true;
    }
    return symbol.declarations.some((handle) => {
      const decl = resolveDecl(handle);
      if (!decl) return false;
      const flags = getCombinedModifierFlags(decl);
      return Boolean(flags & (ModifierFlags.Private | ModifierFlags.Protected));
    });
  }

  // A member belongs to this package's API when it is declared here, or is
  // synthesized from a local mapped type (Record<CanonicalFieldName, ...>).
  // Members inherited from the standard library (Error.stack, Array.map) are not.
  function isOwnMember(symbol) {
    const decls = symbol.declarations;
    return decls.length === 0 || decls.some((handle) => isLocalPath(handle.path));
  }

  function memberLine(symbol, prefix = "") {
    const name = symbol.name;
    const type = checker.getTypeOfSymbol(symbol);
    if (symbol.flags & SymbolFlags.Method) {
      return checker
        .getSignaturesOfType(type, SignatureKind.Call)
        .map((signature) => `${prefix}${name}${signatureText(signature)}`)
        .join("\n");
    }
    const optional = symbol.flags & SymbolFlags.Optional ? "?" : "";
    // Members seen through a mapped type (Readonly<...>) keep their source
    // declarations but no valueDeclaration.
    const decl = resolveDecl(symbol.valueDeclaration ?? symbol.declarations[0]);
    const readonly =
      (decl && getCombinedModifierFlags(decl) & ModifierFlags.Readonly) ||
      (symbol.flags & SymbolFlags.GetAccessor && !(symbol.flags & SymbolFlags.SetAccessor))
        ? "readonly "
        : "";
    let line = `${prefix}${readonly}${name}${optional}: ${typeText(type)}`;
    // A declared type often cannot tell two values apart (every CanonicalField
    // member is a CanonicalFieldMember); a short initializer can.
    const initializer =
      decl && (isPropertyAssignment(decl) || isPropertyDeclaration(decl)) ? decl.initializer : undefined;
    if (initializer && !isFunctionLike(initializer)) {
      const shown = print(initializer);
      if (shown.length <= MAX_INITIALIZER_CHARS) line += ` = ${shown}`;
    }
    return line;
  }

  function collectMembers(symbols, prefix = "") {
    const members = {};
    for (const symbol of symbols) {
      if (isHiddenMember(symbol) || !isOwnMember(symbol)) continue;
      members[symbol.name] = memberLine(symbol, prefix);
    }
    return members;
  }

  function initializerRefs(decl) {
    const refs = new Set();
    const initializer = decl && isVariableDeclaration(decl) ? decl.initializer : undefined;
    if (!initializer) return [];
    const visit = (node) => {
      if (isIdentifier(node)) refs.add(node.text);
      node.forEachChild(visit);
    };
    visit(initializer);
    return [...refs].sort();
  }

  function heritage(decl) {
    const clauses = decl?.heritageClauses ?? [];
    return clauses.length ? ` ${clauses.map(print).join(" ")}` : "";
  }

  function render(symbol, exportName) {
    const decl = resolveDecl(symbol.valueDeclaration ?? symbol.declarations[0]);
    const lines = [];
    let members = {};
    let refs = [];
    if (symbol.flags & SymbolFlags.Class) {
      lines.push(`class ${exportName}${heritage(decl)}`);
      const staticType = checker.getTypeOfSymbol(symbol);
      for (const signature of checker.getSignaturesOfType(staticType, SignatureKind.Construct)) {
        lines.push(`  constructor${signatureText(signature).replace(/^new\s+/, "")}`);
      }
      const statics = collectMembers(checker.getPropertiesOfType(staticType), "static ");
      const instance = collectMembers(checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol)));
      members = { ...Object.fromEntries(Object.entries(statics).map(([k, v]) => [`static ${k}`, v])), ...instance };
    } else if (symbol.flags & (SymbolFlags.Interface | SymbolFlags.TypeAlias)) {
      // Type declarations have no bodies, so the printed source is the API.
      for (const handle of symbol.declarations) {
        const declaration = resolveDecl(handle);
        if (declaration) lines.push(print(declaration));
      }
      if (symbol.flags & SymbolFlags.Interface) {
        members = collectMembers(checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol)));
      }
    } else if (symbol.flags & SymbolFlags.Function) {
      for (const signature of checker.getSignaturesOfType(checker.getTypeOfSymbol(symbol), SignatureKind.Call)) {
        lines.push(`function ${exportName}${signatureText(signature)}`);
      }
    } else {
      const type = checker.getTypeOfSymbol(symbol);
      const kind = symbol.flags & SymbolFlags.Enum ? "enum" : "const";
      if (VERSION_EXPORTS.has(exportName)) {
        lines.push(`${kind} ${exportName}: ${typeText(checker.getBaseTypeOfLiteralType(type))}`);
      } else {
        lines.push(`${kind} ${exportName}: ${typeText(type)}`);
        members = collectMembers(checker.getPropertiesOfType(type));
        refs = initializerRefs(decl);
      }
    }
    members = sortedObject(members);
    for (const line of Object.values(members)) lines.push(...line.split("\n").map((text) => `  ${text}`));
    return { text: lines.join("\n"), refs, members };
  }

  function resolve(symbol) {
    return symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  }

  const modules = {};
  for (const [moduleName, file] of Object.entries(ENTRIES)) {
    const filePath = path.join(PACKAGE_ROOT, "src", file);
    const sourceFile = program.getSourceFile(filePath);
    if (!sourceFile) throw new Error(`entry point not found: src/${file}`);
    const moduleSymbol = checker.getSymbolOfSourceFile(filePath);
    if (!moduleSymbol) throw new Error(`module symbol not found: src/${file}`);
    const exports = {};
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      exports[exported.name] = render(resolve(exported), exported.name);
    }
    modules[moduleName] = sortedObject(exports);
  }

  // Every top-level declaration in src/, exported or not: the driver follows an
  // export's text into these to hash the types it depends on.
  const types = {};
  for (const fileName of program.getSourceFileNames()) {
    if (!isLocalPath(fileName)) continue;
    const sourceFile = program.getSourceFile(fileName);
    if (!sourceFile) continue;
    for (const statement of sourceFile.statements) {
      const names = isVariableStatement(statement)
        ? statement.declarationList.declarations.map((decl) => decl.name)
        : [statement.name];
      for (const nameNode of names) {
        if (!nameNode || !isIdentifier(nameNode)) continue;
        if (
          !isVariableStatement(statement) &&
          !isClassDeclaration(statement) &&
          !isInterfaceDeclaration(statement) &&
          !isTypeAliasDeclaration(statement) &&
          !isEnumDeclaration(statement)
        ) {
          continue;
        }
        const symbol = checker.getSymbolAtLocation(nameNode);
        if (!symbol || types[nameNode.text]) continue;
        types[nameNode.text] = render(symbol, nameNode.text);
      }
    }
  }

  process.stdout.write(`${JSON.stringify({ modules, types: sortedObject(types) })}\n`);
}

try {
  main();
} finally {
  api.close();
}
