// Serve each fixture through independently named loopback endpoints. Bind both address families so local
// resolver order does not change which recorded source workerd can reach.
import http from "node:http";

const listen = (server, port, host) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, () => { server.off("error", reject); resolve(); });
});

export async function loopback(port, serve) {
  const v4 = http.createServer(serve), v6 = http.createServer(serve);
  await listen(v4, port, "127.0.0.1");
  try { await listen(v6, port, "::1"); }
  catch (e) { v4.close(); throw e; }
  return { server: v4, close: () => { v4.close(); v6.close(); } };
}
