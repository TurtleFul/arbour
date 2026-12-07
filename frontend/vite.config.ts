import { defineConfig } from "vite";
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import viteCompression from "vite-plugin-compression";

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
            allow: [ "frontend/src", "../CHANGELOG.md" ],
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
            adapter: adapter({
                pages: "frontend-dist",
                assets: "frontend-dist",
                fallback: "index.html",
            }),
            files: {
                src: "frontend/src",
                assets: "frontend/public",
            },
        }),
        {
            name: "watch-external-files",
            configureServer(server) {
                server.watcher.add("../CHANGELOG.md");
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
