import { build } from "esbuild";
import fs from "node:fs/promises";
const path = new URL(
  "../node_modules/hash-wasm/dist/index.esm.js",
  import.meta.url,
);
let library = await fs.readFile(path, "utf8");
const wasm = {};
for (const name of ["argon2", "blake2b"]) {
  const match = [
    ...library.matchAll(
      /var name([^ ]*) = "([^"]+)";\nvar data\1 = "([^"]+)";/g,
    ),
  ].find((m) => m[2] === name);
  if (!match) throw Error("Pinned hash-wasm layout changed");
  wasm[name] = Buffer.from(match[3], "base64");
}
await fs.mkdir(new URL("../dist/", import.meta.url), { recursive: true });
for (const [name, bytes] of Object.entries(wasm))
  await fs.writeFile(new URL(`../dist/${name}.wasm`, import.meta.url), bytes);
const prefix =
  Object.keys(wasm)
    .map((name) => `import ${name}Module from './${name}.wasm';`)
    .join("\n") +
  `\nconst STATIC_MODULES={argon2:argon2Module,blake2b:blake2bModule};\n`;
library =
  prefix +
  library.replace(
    "WebAssembly.compile(asm)",
    "Promise.resolve(STATIC_MODULES[binary.name])",
  );
await build({
  entryPoints: [new URL("../src/index.mjs", import.meta.url).pathname],
  outfile: new URL("../dist/worker.mjs", import.meta.url).pathname,
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  mainFields: ["module", "main"],
  external: ["cloudflare:workers", "./argon2.wasm", "./blake2b.wasm"],
  plugins: [
    {
      name: "static-argon-wasm",
      setup(b) {
        b.onLoad({ filter: /hash-wasm\/dist\/index\.esm\.js$/ }, () => ({
          contents: library,
          loader: "js",
        }));
      },
    },
  ],
});
console.log("Worker built with static Argon2 WASM modules.");
