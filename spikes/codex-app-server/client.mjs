// Minimal JSON-RPC 2.0 client for `codex app-server` over WebSocket.
//
// Transport findings (codex-cli 0.144.5):
//   - `--listen ws://127.0.0.1:PORT` serves JSON-RPC as one JSON object per
//     WebSocket text frame (plus /readyz and /healthz over HTTP).
//   - `--listen unix://PATH` is the SAME WebSocket protocol over a unix domain
//     socket (the server answers an HTTP 101 upgrade); raw JSONL on the socket
//     is closed without a reply. Node's global WebSocket cannot dial a unix
//     socket, so the spike uses the loopback ws:// listener.
//   - stdio (`codex app-server` with no --listen) is JSONL, but a stdio server
//     is private to the process that spawned it, so nothing can attach to it.
//
// The client handles request/response matching, server->client requests
// (approvals) via a handler, and a notification listener. Throwaway spike code.

export class AppServerClient {
  constructor(opts = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.notificationListeners = [];
    this.serverRequestHandler =
      opts.onServerRequest ??
      (async () => {
        throw new Error("no server-request handler");
      });
    this.log = opts.log ?? (() => undefined);
  }

  static async connect(url, opts) {
    const c = new AppServerClient(opts);
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", (e) => rej(new Error(`websocket error: ${e.message ?? e}`)), {
        once: true,
      });
    });
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        c.log("non-json frame", String(ev.data).slice(0, 200));
        return;
      }
      c.dispatch(msg);
    });
    ws.addEventListener("close", (ev) => c.log("websocket closed", ev.code, ev.reason));
    c.write = (s) => ws.send(s);
    c.close = () => ws.close();
    return c;
  }

  dispatch(msg) {
    if (msg.id !== undefined && msg.method) {
      // server -> client request (approval etc.)
      this.log("<- server request", msg.method, JSON.stringify(msg.params));
      Promise.resolve(this.serverRequestHandler(msg.method, msg.params, msg.id))
        .then((result) => this.send({ id: msg.id, result }))
        .catch((e) => this.send({ id: msg.id, error: { code: -32000, message: String(e) } }));
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { rpc: msg.error }));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method) {
      for (const l of this.notificationListeners) l(msg.method, msg.params);
    }
  }

  send(obj) {
    this.write(JSON.stringify(obj));
  }

  request(method, params = {}) {
    const id = this.nextId++;
    this.log("-> request", method, JSON.stringify(params));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method, params = {}) {
    this.send({ method, params });
  }

  onNotification(fn) {
    this.notificationListeners.push(fn);
    return () => {
      this.notificationListeners = this.notificationListeners.filter((f) => f !== fn);
    };
  }

  /** Resolve the first notification matching `pred`, or reject after `ms`. */
  waitFor(pred, ms = 60_000, label = "notification") {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        off();
        reject(new Error(`timeout waiting for ${label}`));
      }, ms);
      const off = this.onNotification((method, params) => {
        if (pred(method, params)) {
          clearTimeout(t);
          off();
          resolve({ method, params });
        }
      });
    });
  }

  async initialize(name = "vox-spike") {
    const r = await this.request("initialize", {
      clientInfo: { name, title: "Agent Vox spike", version: "0.0.0" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.notify("initialized", {});
    return r;
  }
}

export function serverUrl(argv = process.argv) {
  const i = argv.indexOf("--url");
  return (i >= 0 && argv[i + 1]) || process.env.CODEX_APP_SERVER_URL || "ws://127.0.0.1:7788";
}

export function connect(opts = {}) {
  return AppServerClient.connect(serverUrl(), opts);
}
