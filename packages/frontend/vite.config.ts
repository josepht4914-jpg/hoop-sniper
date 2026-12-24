import { defineConfig, type Connect } from "vite";
import defenders from "./api/defenders";
import shots from "./api/shots";
import gamelog from "./api/gamelog";
import nba from "./api/nba";
import scoreboard from "./api/scoreboard.js";

function setupScores(server: { middlewares: Connect.Server }) {
  server.middlewares.use("/api/defenders", defenders);
  server.middlewares.use("/api/shots", shots);
  server.middlewares.use("/api/gamelog", gamelog);
  server.middlewares.use("/scores/nba", scoreboard);
  server.middlewares.use("/scores/data", nba);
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
