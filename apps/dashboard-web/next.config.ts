import type { NextConfig } from "next";

/** Where `next dev` forwards /api while developing (the dashboard API's default address). */
const API_ORIGIN = process.env.KVDB_DASHBOARD_API ?? "http://127.0.0.1:7380";

const config: NextConfig = {
  // `next build` writes plain HTML, CSS and JS to out/. The dashboard API serves those files
  // itself, so the whole dashboard is one process on one port (ADR-0011).
  output: "export",
  // Static files have no server to add security headers, and nothing here needs Next's
  // image optimiser (it needs a server).
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
  // next dev would otherwise write an AGENTS.md (notes for AI coding tools) into this folder.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

// Rewrites need a Next server, so they only exist in `next dev`: there the page is served on
// port 3000 and its /api calls are forwarded to the API, keeping them same-origin.
if (process.env.NODE_ENV === "development") {
  config.rewrites = async () => [
    { source: "/api/:path*", destination: `${API_ORIGIN}/api/:path*` },
  ];
}

export default config;
