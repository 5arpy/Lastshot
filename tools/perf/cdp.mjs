// Runs one JavaScript expression in the test copy's first page over the
// WebView2 debugging port. Usage: node cdp.mjs <port> "<expression>"
const port = Number(process.argv[2] || 9351);
const expr = process.argv[3] || "1";
const pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === "page");
const t = pages.find((p) => !p.url.includes("frame")) ?? pages[0];
if (!t) {
  console.log("no page");
  process.exit(2);
}
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: false } }));
setTimeout(() => process.exit(0), 1500);
