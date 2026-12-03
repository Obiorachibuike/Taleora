const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    // Runs src/instrumentation.ts once on server start (startup environment report).
    instrumentationHook: true,
    // Keep native/wasm-adjacent packages out of the webpack bundle — they handle
    // their own path/URL logic (e.g. PGlite wasm loading) which breaks when bundled.
    serverComponentsExternalPackages: ["@electric-sql/pglite", "pg", "jszip", "pdfkit", "docx"],
    // Route handlers stream SSE progress; keep body size limit generous for editor payloads.
    serverActions: { bodySizeLimit: "4mb" },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob: https:",
              "font-src 'self' data:",
              "connect-src 'self'",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
            ].join("; "),
          },
        ],
      },
    ];
  },
};

export default nextConfig;
