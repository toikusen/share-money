import type { NextConfig } from "next";

// Every production build gets a version of its own, which open pages compare
// with /version to notice a deploy. Kept in process.env because the build reads
// this file again in its worker processes and all of them must agree. Empty in
// development: no version, no update offer.
if (process.env.NODE_ENV === "production") {
  process.env.NEXT_PUBLIC_APP_VERSION ||= `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
}

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION ?? "",
  },
};

export default nextConfig;
