/** @type {import('next').NextConfig} */
// Optional Python backend. Leave BACKEND_URL unset on Vercel: the site then runs on its own,
// with the advisor at app/api/advise and the sample yield model inside the prototype page.
const BACKEND_URL = process.env.BACKEND_URL;

const nextConfig = {
  async rewrites() {
    return {
      // The home page serves the latest prototype (public/prototype.html), which has the
      // desktop layout and every new feature. The React screens in app/ are the earlier version.
      beforeFiles: [{ source: "/", destination: "/prototype.html" }],
      // When a backend is configured, other /api/* calls are forwarded to it. Routes in
      // app/api (such as /api/advise) are matched first and are not forwarded.
      afterFiles: BACKEND_URL
        ? [{ source: "/api/:path*", destination: `${BACKEND_URL}/api/:path*` }]
        : [],
    };
  },
};

export default nextConfig;
