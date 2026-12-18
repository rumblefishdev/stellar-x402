// The facilitator the x402 e2e suite starts, standing in for the one under test (ADR 0009). It
// answers the suite's /health and /close itself and forwards the payment calls to
// GATE_FACILITATOR_URL, with GATE_API_KEY as their API key when it is set. The suite copies only
// this folder into its checkout, so it uses Node built-ins only.
import { createServer } from "node:http";
import { text } from "node:stream/consumers";

const target = process.env.GATE_FACILITATOR_URL;
const apiKey = process.env.GATE_API_KEY;
// 0 lets the system pick a free port; the "listening" line names the one bound.
const port = /^\d+$/.test(process.env.PORT ?? "") ? Number(process.env.PORT) : NaN;
if (!target || !(port <= 65535)) {
  console.error("GATE_FACILITATOR_URL and PORT (0-65535) must be set");
  process.exit(1);
}

const forwarded = new Set(["POST /verify", "POST /settle", "GET /supported"]);
// These describe the connection or the raw bytes, and fetch has already decoded the body.
const notForwarded = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  return res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const route = `${req.method} ${req.url}`;
  if (route === "GET /health") return send(res, 200, { status: "ok" });
  if (route === "POST /close") {
    send(res, 200, { message: "Proxy shutting down" });
    return res.on("finish", () => process.exit(0));
  }
  if (!forwarded.has(route)) return send(res, 404, { error: "not_found" });

  const started = Date.now();
  try {
    const body = req.method === "POST" ? await text(req) : undefined;
    const answer = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers: {
        ...(body && { "content-type": "application/json" }),
        ...(body && apiKey && { authorization: `Bearer ${apiKey}` }),
      },
      body,
    });
    const answerBody = await answer.text();
    console.log(`${route} -> ${answer.status} in ${Date.now() - started} ms`);
    const headers = [...answer.headers].filter(([name]) => !notForwarded.has(name));
    res.writeHead(answer.status, Object.fromEntries(headers));
    res.end(answerBody);
  } catch (error) {
    // The suite sees a 502; the cause goes to stderr.
    console.error(`${route} failed after ${Date.now() - started} ms:`, error);
    send(res, 502, { error: "facilitator_unreachable" });
  }
});

// Only this machine: the suite and its servers call http://localhost:<PORT>.
server.listen(port, "localhost", () => {
  console.log(`Facilitator listening on port ${server.address().port}, forwarding to ${target}`);
});
