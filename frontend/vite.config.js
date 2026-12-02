import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// API_URL is where the Python backend listens (inside a container: the host, not localhost).
const target = process.env.API_URL || "http://localhost:8000";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { "/api": { target, changeOrigin: true } } },
});
