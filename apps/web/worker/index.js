// The web app's only server code. Cloudflare runs it just for requests that match no file in dist/ and aren't page
// navigations (those get index.html, the SPA fallback). A missing /assets/* file is a chunk from an older deploy that
// an open tab still asks for: answer 404 rather than the HTML shell, so the app sees a plain failed import and reloads
// (lib/staleBuild.ts). Everything else still gets the shell, as before.

const NOT_FOUND = { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } };

export default {
  /**
   * @param {Request} request
   * @param {{ ASSETS: { fetch: (request: Request) => Promise<Response> } }} env
   * @returns {Promise<Response>}
   */
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith("/assets/")) return new Response("Not found", NOT_FOUND);
    return env.ASSETS.fetch(request);
  },
};
