import path from "node:path";
import { defineConfig } from "vite";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import viteCompression from "vite-plugin-compression";

const frontendDir = import.meta.dirname;
const rootDir = path.resolve(frontendDir, "..");
const viteCompressionFilter = /\.(js|mjs|json|css|html|svg)$/i;

export default defineConfig({
    server: {
        port: 5173,
        proxy: {
            "/api": { target: "http://localhost:5001",
                xfwd: true },
            "/mcp": { target: "http://localhost:5001",
                xfwd: true },
            "/.well-known": { target: "http://localhost:5001",
                xfwd: true },
            "/oauth/register": { target: "http://localhost:5001",
                xfwd: true },
            "/oauth/authorize": { target: "http://localhost:5001",
                xfwd: true },
            "/oauth/consent-info": { target: "http://localhost:5001",
                xfwd: true },
            "/oauth/token": { target: "http://localhost:5001",
                xfwd: true },
            "/oauth/revoke": { target: "http://localhost:5001",
                xfwd: true },
        },
        fs: {
            // SvelteKit hardcodes path.resolve('src') in its allow list, but this
            // project keeps source under frontend/src/ — so lang/ and other dirs
            // outside lib/ and routes/ are blocked without this explicit entry.
            allow: [
                path.resolve(frontendDir, "src"),
                path.resolve(rootDir, "CHANGELOG.md"),
            ],
        },
    },
    define: {
        FRONTEND_VERSION: JSON.stringify(process.env.npm_package_version),
    },
    plugins: [
        sveltekit({
            preprocess: vitePreprocess({
                scss: {
                    silenceDeprecations: [
                        "import",
                        "global-builtin",
                        "color-functions",
                        "if-function",
                    ],
                },
            }),
            outDir: path.resolve(rootDir, ".svelte-kit"),
            adapter: adapter({
                pages: path.resolve(rootDir, "frontend-dist"),
                assets: path.resolve(rootDir, "frontend-dist"),
                fallback: "index.html",
            }),
            files: {
                src: path.resolve(frontendDir, "src"),
                assets: path.resolve(frontendDir, "public"),
            },
        }),
        {
            name: "watch-external-files",
            configureServer(server) {
                server.watcher.add(path.resolve(rootDir, "CHANGELOG.md"));
            },
            handleHotUpdate({ file, server }) {
                if (file.endsWith("CHANGELOG.md")) {
                    server.ws.send({ type: "full-reload" });
                    return [];
                }
            }
        },
        viteCompression({
            algorithm: "gzip",
            filter: viteCompressionFilter,
        }),
        viteCompression({
            algorithm: "brotliCompress",
            filter: viteCompressionFilter,
        }),
    ],
});
