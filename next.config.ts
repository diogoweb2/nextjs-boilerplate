import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // Funding receipts (BUSINESS_RULES.md §30) are uploaded through a Server
      // Action: photos are shrunk in the browser first, but a multi-page PDF can
      // be a few MB. Kept under Vercel's 4.5 MB request cap.
      bodySizeLimit: "4mb",
    },
  },
};

export default nextConfig;
