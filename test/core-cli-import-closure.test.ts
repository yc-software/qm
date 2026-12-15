import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");

const specifiers = (file: string): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const declared = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier;
    const loaded =
      ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0];
    const specifier = declared || loaded;
    if (specifier && ts.isStringLiteralLike(specifier)) found.push(specifier.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, stripTypeScriptTypes(readFileSync(file, "utf8")), ts.ScriptTarget.Latest));
  return found;
};

const runtimeImports = (file: string): string[] =>
  specifiers(file)
    .filter((spec) => spec.startsWith("."))
    .map((spec) => relative(root, resolve(dirname(file), spec)));

const reachable = (entry: string): Set<string> => {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const target of runtimeImports(join(root, file)))
      if (target.endsWith(".ts") && existsSync(join(root, target))) walk(target);
  };
  walk(entry);
  return seen;
};

const copiedCliSources = (dockerfile: string): Set<string> =>
  new Set(
    readFileSync(join(root, dockerfile), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("COPY cli/src/") && line.endsWith(" ./cli/src/"))
      .flatMap((line) => line.split(" ").slice(1, -1)),
  );

const tsFiles = (dir: string): string[] =>
  readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => join(root, dir, f));

test("core reaches only the cli/src files the core image copies, and those import nothing else", () => {
  const copied = copiedCliSources("deploy/core/Dockerfile");
  assert.ok(copied.size > 0, "deploy/core/Dockerfile should COPY the shared cli/src files");

  const reached = tsFiles("src")
    .flatMap(runtimeImports)
    .filter((p) => p.startsWith("cli/"));
  assert.ok(reached.length > 0);
  for (const target of reached) assert.ok(copied.has(target), `core imports ${target}, which the image does not copy`);

  for (const file of copied) {
    for (const target of runtimeImports(join(root, file))) {
      assert.ok(copied.has(target), `${file} imports ${target}, which the image does not copy`);
    }
  }
});

test("the egress proxy image copies every cli/src file that its entry point reaches", () => {
  const copied = copiedCliSources("deploy/egress-proxy/Dockerfile");
  assert.ok(copied.size > 0, "deploy/egress-proxy/Dockerfile should COPY the shared cli/src files");
  const reached = [...reachable("src/egress-authz-main.ts")].filter((file) => file.startsWith("cli/"));
  assert.ok(reached.length > 0);
  for (const target of reached)
    assert.ok(copied.has(target), `the egress proxy reaches ${target}, which the image does not copy`);
});

test("loading config does not pull a sandbox provider SDK into every process", () => {
  const packages = [...reachable("src/config.ts")]
    .flatMap((file) => specifiers(join(root, file)))
    .filter((spec) => !spec.startsWith(".") && !spec.startsWith("node:"));
  for (const pkg of ["@renderinc/sdk", "modal", "e2b", "@aws-sdk/client-s3"])
    assert.ok(!packages.some((p) => p === pkg || p.startsWith(`${pkg}/`)), `config loads ${pkg}`);
});
