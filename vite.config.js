import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { defineConfig } from "vite";

function odometerServiceWorker() {
  let output;
  return {
    name: "odometer-service-worker",
    apply: "build",
    configResolved(config) { output = resolve(config.root, config.build.outDir); },
    async closeBundle() {
      const html = await readFile(resolve(output, "odometer/index.html"), "utf8");
      const links = Array.from(html.matchAll(/(?:href|src)="(\/(?:assets|odometer)\/[^"]+)"/g), match => match[1]);
      const manifest = JSON.parse(await readFile(resolve(output, "odometer/manifest.webmanifest"), "utf8"));
      const fonts = [];
      for (const stylesheet of links.filter(path => path.endsWith(".css"))) {
        const css = await readFile(resolve(output, "." + stylesheet), "utf8");
        for (const [, path] of css.matchAll(/url\(["']?(\/fonts\/[^"')]+\.woff2)["']?\)/g)) fonts.push(path);
      }
      const paths = [...new Set([...links, ...fonts, ...manifest.icons.map(icon => icon.src)])];
      const worker = await readFile(new URL("./src/odometer/sw.js", import.meta.url), "utf8");
      const version = createHash("sha256").update(worker).update(html);
      for (const asset of paths) version.update(await readFile(resolve(output, "." + asset)));
      await writeFile(resolve(output, "odometer/sw.js"), worker
        .replace("__SHELL_VERSION__", JSON.stringify(version.digest("hex").slice(0, 16)))
        .replace("__SHELL_FILES__", JSON.stringify(["/odometer/", ...paths])));
    }
  };
}

export default defineConfig({
  build: { rollupOptions: { input: { main: "index.html", odometer: "odometer/index.html" } } },
  plugins: [odometerServiceWorker()]
});
