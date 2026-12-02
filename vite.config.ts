import { execSync } from "child_process";
import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// The version and the commit a build comes from, shown in Settings > App > About.
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as { version: string };
let commit = "";
let commitDate = "";
try {
  commitDate = execSync("git log -1 --format=%cs", { cwd: __dirname, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  commit = execSync("git rev-parse --short HEAD", { cwd: __dirname, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  if (execSync("git status --porcelain --untracked-files=no", { cwd: __dirname, stdio: ["ignore", "pipe", "ignore"] }).toString().trim()) commit += "+";
} catch {
  /* not a git checkout */
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_COMMIT__: JSON.stringify(commit),
    __APP_DATE__: JSON.stringify(commitDate),
    // True in the Pro build (it adds its modules through the `lastshot-pro` seam); false in the free build.
    __PRO__: JSON.stringify(process.env.VITE_PRO === "1" || process.env.VITE_PRO_BOARD === "1"),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      // Open core: Lastshot Pro code only with VITE_PRO=1 or VITE_PRO_BOARD=1
      // (src/popout/pro-api.ts).
      "lastshot-pro": path.resolve(
        __dirname,
        process.env.VITE_PRO === "1" || process.env.VITE_PRO_BOARD === "1" ? "src/pro/index.ts" : "src/popout/no-pro.ts",
      ),
      // Lastshot Pro's Cables section only with VITE_PRO_CABLES=1 (with the
      // `pro-cables` cargo feature); the free build bundles no cable UI.
      "lastshot-cables": path.resolve(
        __dirname,
        process.env.VITE_PRO_CABLES === "1" ? "src/components/CablesSection.tsx" : "src/lib/no-cables.ts",
      ),
    },
  },
  server: {
    watch: {
      // Never watch the Rust build tree: `cargo` locks files under
      // src-tauri/target while building and Vite's watcher crashes the dev
      // server with EBUSY (which also kills `tauri dev`).
      ignored: ["**/src-tauri/**"],
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
