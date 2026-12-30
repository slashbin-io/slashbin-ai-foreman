import http from "node:http";

/**
 * A local stand-in for the work-request service: MCP over HTTP with the request rules the plug-in relies on. `calls`
 * holds every tool call answered, `requests` every request by id. `mode`: "up", "down" (HTTP 503), "denied" (HTTP 401),
 * or "lost" (it acts, then answers 503).
 */
export async function startService({ key = "test-work-request-key", agents = ["EM", "SRE"] } = {}) {
  const s = { mode: "up", calls: [], requests: new Map(), attempts: 0, agents };
  const byKey = new Map();
  class No extends Error {}
  const known = (id) => s.requests.get(id) ?? (() => { throw new No("No such request."); })();
  const tools = {
    request_work({ to, work, doneMeans, requestKey }) {
      if (!s.agents.includes(to)) throw new No(`No agent named ${to} in your organization.`);
      let r = byKey.get(requestKey);
      if (!r) {
        r = { id: `req-${s.requests.size + 1}`, state: "requested", to, work, doneMeans, requestKey };
        byKey.set(requestKey, r); s.requests.set(r.id, r);
      }
      if (r.to !== to || r.work !== work || r.doneMeans !== doneMeans) throw new No("This requestKey already names a request with a different recipient, work or doneMeans.");
      return r;
    },
    get_request: ({ requestId }) => known(requestId),
    close_request({ requestId, outcome, reason }) {
      const r = known(requestId);
      const from = outcome === "done" ? ["returned"] : ["requested", "accepted", "needs_input", "returned"];
      if (!from.includes(r.state)) throw new No(`The request is ${r.state}.`);
      if (outcome === "cancel" && !reason) throw new No("reason: required to cancel");
      return Object.assign(r, { state: outcome === "done" ? "done" : "cancelled", reason });
    },
  };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      s.attempts++;
      if (s.mode === "down") return res.writeHead(503).end();
      if (s.mode === "denied" || req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end();
      const { id, params } = JSON.parse(Buffer.concat(chunks));
      let result;
      try {
        result = { content: [{ type: "text", text: JSON.stringify(tools[params.name](params.arguments)) }] };
        s.calls.push({ tool: params.name, args: params.arguments });
      } catch (e) {
        if (!(e instanceof No)) throw e;
        result = { isError: true, content: [{ type: "text", text: e.message }] };
      }
      if (s.mode === "lost") return res.writeHead(503).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  s.url = `http://127.0.0.1:${srv.address().port}/mcp`;
  s.key = key;
  s.all = () => [...s.requests.values()];
  s.close = async () => { srv.closeAllConnections(); await new Promise((ok) => srv.close(ok)); };
  return s;
}
