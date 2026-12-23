import { defineConfig, type Connect } from "vite";
import scoreboard from "./api/scoreboard.js";

function setupScores(server: { middlewares: Connect.Server }) {
  server.middlewares.use("/scores/nba", scoreboard);
}
import react from "@vitejs/plugin-react";
import path from "path";

export default defineConfig({
  plugins: [react(), {name: "nba-scoreboard", configureServer: setupScores, configurePreviewServer: setupScores}],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
  },
});
