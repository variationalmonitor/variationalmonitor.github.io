// The watch's deployed entry: the scheduled check (worker.js) and, for the relay only, a Notify entrypoint reached
// through a service binding (relay/wrangler.toml, entrypoint "Notify"). An RPC call over a service binding is not an
// HTTP request: the watch keeps no route, no workers.dev and no preview address, and every HTTP request still gets 404.
// worker.js stays free of Cloudflare imports so its tests run in node.
import { WorkerEntrypoint } from "cloudflare:workers";
import watch, { relayNotice } from "./worker.js";

export class Notify extends WorkerEntrypoint {
  async send(text) {
    return relayNotice(this.env, text);
  }
}

export default watch;
