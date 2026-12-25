import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

/** The team server that `pnpm dev` passes `/api` on to, for the app in a browser. */
const teamServer = process.env.OPENBOARD_SERVER || "http://localhost:7440";

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    proxy: {
      "/api": {
        target: teamServer,
        ws: true,
        changeOrigin: true,
        // The server takes changes only from its own origin. A page of this dev server counts as that
        // here; any other origin is passed on as it is, for the server to refuse.
        configure: (proxy) => {
          const ownOrigin = (request: { setHeader(name: string, value: string): void }, incoming: { headers: { origin?: string; host?: string } }) => {
            if (incoming.headers.origin === `http://${incoming.headers.host}`) request.setHeader("origin", new URL(teamServer).origin);
          };
          proxy.on("proxyReq", ownOrigin);
          proxy.on("proxyReqWs", ownOrigin);
        },
      },
    },
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
