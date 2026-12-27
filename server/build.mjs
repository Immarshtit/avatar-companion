import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  absWorkingDir: root,
  entryPoints: ["./ui/client.js"],
  // Keep resolution local even when Windows denies directory listings above PLUGIN_ROOT.
  plugins: [{
    name: "local-modules",
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, ({ path: specifier, importer }) => {
        // Use the SDK's browser bundle so Node-only transports stay out of the iframe.
        if (specifier === "@modelcontextprotocol/ext-apps") specifier += "/app-with-deps";
        const file = specifier.startsWith(".")
          ? path.resolve(importer ? path.dirname(importer) : root, specifier)
          : fileURLToPath(import.meta.resolve(specifier));
        if (!file.startsWith(root + path.sep)) throw new Error("Dependency outside server");
        return { path: file, namespace: "local", sideEffects: false };
      });
      builder.onLoad({ filter: /.*/, namespace: "local" }, ({ path: file }) => ({
        contents: fs.readFileSync(file, "utf8"), loader: "js",
      }));
    },
  }],
  bundle: true,
  format: "iife",
  charset: "utf8",
  minify: true,
  write: false,
  supported: { "inline-script": true },
});
const template = fs.readFileSync(path.join(root, "ui/template.html"), "utf8");
const marker = "<!--AVATAR_CLIENT-->";
if (template.split(marker).length !== 2 || !template.includes("<!--AVATAR_BOOTSTRAP-->")) {
  throw new Error("Invalid panel template");
}
const script = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = template.replace(marker, () => script);
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist/panel.html"), html);
console.log(`Built server/dist/panel.html (${Buffer.byteLength(html)} bytes)`);
