#!/usr/bin/env node
// Reads TypeScript and JavaScript files for code-map.py.
//
// usage: node code-map-ts.mjs <package.json next to node_modules>
//        (the list of files as a JSON array on stdin)
//
// Prints {path: {imports: [specifier], symbols: [{name, line, end, signature, calls}]}}.
// Syntax only, without the type checker: fast, and it needs no tsconfig.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

// TypeScript 7 has no stable parser API yet; typescript-parser is 6.x.
const ts = createRequire(resolve(process.argv[2]))("typescript-parser");

function lineOf(file, position) {
  return file.getLineAndCharacterOfPosition(position).line + 1;
}

// The declaration up to where its body or value starts.
function head(file, node, end) {
  return file.text
    .slice(node.getStart(file), end)
    .replace(/\s+/g, " ")
    .replace(/\s*(=>|=|\{)\s*$/, "")
    .trim();
}

function calledName(target) {
  if (ts.isIdentifier(target)) return target.text;
  return ts.isPropertyAccessExpression(target) ? target.name.text : undefined;
}

// Calls, constructions and JSX elements below a node, by name.
function callsIn(node) {
  const names = new Set();
  const visit = (child) => {
    let name;
    if (ts.isCallExpression(child) || ts.isNewExpression(child)) {
      name = calledName(child.expression);
    } else if (ts.isJsxOpeningElement(child) || ts.isJsxSelfClosingElement(child)) {
      name = calledName(child.tagName);
    }
    if (name) names.add(name);
    ts.forEachChild(child, visit);
  };
  visit(node);
  return [...names].sort();
}

function isExported(statement) {
  return statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

function classMembers(file, owner, add) {
  for (const member of owner.members) {
    if (!member.body) continue;
    const name = member.name ? member.name.getText(file) : "constructor";
    const headEnd = member.body.getStart(file);
    add({ name: `${owner.name.text}.${name}`, node: member, headEnd, body: member.body });
  }
}

function variables(file, statement, add) {
  const declarations = statement.declarationList.declarations;
  for (const declaration of declarations) {
    if (!ts.isIdentifier(declaration.name)) continue;
    const name = declaration.name.text;
    const node = declarations.length === 1 ? statement : declaration;
    const value = declaration.initializer;
    if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
      const headEnd = value.body.getStart(file);
      add({ name, node, headEnd, body: value.body, range: statement });
    } else if (isExported(statement)) {
      const headEnd = (declaration.type ?? declaration.name).getEnd();
      add({ name, node, headEnd, body: value, range: statement });
    }
  }
}

// A top-level statement as {name, node, headEnd, body}, when it declares one symbol.
function declared(file, node) {
  if (ts.isFunctionDeclaration(node)) {
    const headEnd = node.body ? node.body.getStart(file) : node.getEnd();
    return { name: node.name?.text ?? "default", node, headEnd, body: node.body };
  }
  if (!node.name) return undefined;
  if (
    ts.isClassDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isEnumDeclaration(node)
  ) {
    return { name: node.name.text, node, headEnd: node.members.pos };
  }
  if (ts.isTypeAliasDeclaration(node)) {
    return { name: node.name.text, node, headEnd: node.type.getStart(file) };
  }
  return undefined;
}

function symbolsOf(file) {
  const found = [];
  const add = ({ name, node, headEnd, body, range = node }) =>
    found.push({
      name,
      line: lineOf(file, range.getStart(file)),
      end: lineOf(file, range.getEnd()),
      signature: head(file, node, headEnd),
      calls: body ? callsIn(body) : [],
    });
  for (const statement of file.statements) {
    const symbol = declared(file, statement);
    if (symbol) add(symbol);
    if (ts.isClassDeclaration(statement) && statement.name) classMembers(file, statement, add);
    if (ts.isVariableStatement(statement)) variables(file, statement, add);
  }
  return found;
}

function importsOf(file) {
  return file.statements
    .filter((statement) => ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
    .map((statement) => statement.moduleSpecifier?.text)
    .filter(Boolean);
}

const result = {};
for (const path of JSON.parse(readFileSync(0, "utf8"))) {
  const text = readFileSync(path, "utf8");
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  result[path] = { imports: importsOf(file), symbols: symbolsOf(file) };
}
process.stdout.write(JSON.stringify(result));
