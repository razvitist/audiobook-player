import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);

export function evaluate(path, overrides = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (name) => overrides[name] ?? require(name),
    URL, AbortController, performance, navigator: {},
    window: new EventTarget(), document: new EventTarget(),
  });
  return exports;
}

export const progress = evaluate("../src/lib/progress.ts");

export function createLibrary(db, overrides = {}) {
  return evaluate("../src/store/useLibrary.ts", {
    "zustand/middleware": {
      persist: (config) => config,
      createJSONStorage: () => undefined,
    },
    "@/lib/progress": progress, "@/lib/metadata": {},
    "@/lib/import": {}, "@/lib/chapters": {}, "@/lib/db": db,
    ...overrides,
  });
}
