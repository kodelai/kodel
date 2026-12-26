# Ports of workspaces in a browser

A port an agent opens with `workspace_open_port` always opens in full on the node's machine and in the desktop app.
`node.forwards.remote` says how it opens in a browser on another device (the web window of a remote node):

On the node's machine it opens at a host of its own, `ws-<id>.localhost:<port of the node>`: give the person the link
`workspace_open_port` answers, never `http://localhost:<port>`.

- `off`: it does not; the person opens it on the node's machine or in the desktop app.
- `path` (the default): under the node's own address, `/fwd/<id>/…`, with nothing to set up. It is a sandboxed
  preview: the page has no cookies of its own in the browser, no localStorage, sessionStorage, IndexedDB or service
  worker, and a URL that starts with `/` leaves the port. Cookies the program's server sets still work (the node
  keeps them). Fit for a mockup, a static build or an HTML preview served with relative URLs (Vite: `base: './'`);
  not for a dev server with HMR or an app that keeps data in the browser.
- `ports`: each forward at a port of its own of the node's address, from `node.forwards.ports` (ports and
  ranges split by commas, like `4000-4019,4200`, at most 100): everything works, as on the node's machine. Behind Tailscale Serve each port of the range is served
  once by the person (`tailscale serve --bg --https=<port> http://127.0.0.1:<port>`), behind a TLS proxy likewise.

When an app needs browser storage or a dev server and the node is on `path`, propose `node.forwards.remote: ports`
with a range, and tell the person what they set up for it.

<!-- reference -->
