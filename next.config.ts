import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  agentRules: false,
  devIndicators: false,
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "X-Frame-Options", value: "DENY" },
      ],
    }, {
      source: "/:sensitive(confirm|unsubscribe)/:path*",
      headers: [{ key: "Referrer-Policy", value: "no-referrer" }, { key: "Cache-Control", value: "private, no-store" },{ key:"X-Robots-Tag",value:"noindex" }],
    }, {
      source: "/api/preferences/:path*",
      headers: [{ key: "Referrer-Policy", value: "no-referrer" }, { key: "Cache-Control", value: "private, no-store" },{ key:"X-Robots-Tag",value:"noindex" }],
    }, {
      source: "/auth/:path*",
      headers: [{ key: "Referrer-Policy", value: "no-referrer" },{ key:"Cache-Control",value:"private, no-store" },{ key:"X-Robots-Tag",value:"noindex" }],
    }, {
      source: "/sign-in",
      headers: [{ key: "Cache-Control", value: "private, no-store" },{ key:"X-Robots-Tag",value:"noindex" }],
    }, {
      source: "/api/:session(workspace|export|open-houses)/:path*",
      headers: [{ key: "Cache-Control", value: "private, no-store" },{ key:"X-Robots-Tag",value:"noindex" }],
    }];
  },
};
export default config;
