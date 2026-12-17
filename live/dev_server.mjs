// Run the relay locally:  node live/dev_server.mjs  [port]
// Keys come from the environment, e.g.  KEY_511=... node live/dev_server.mjs
// Then open the map with  ?relay=http://localhost:8787/live.json
import http from "node:http";
import relay from "./relay.js";

const port = Number(process.argv[2] || process.env.PORT || 8787);

http.createServer(async (req, res) => {
  try {
    const request = new Request(`http://${req.headers.host || "localhost"}${req.url}`, { method: req.method, headers: req.headers });
    const out = await relay.fetch(request, process.env);
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("relay error");
    console.error(e);
  }
}).listen(port, () => console.log(`live relay on http://localhost:${port}/live.json`));
