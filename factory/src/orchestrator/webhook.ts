// The webhook listener, as an Intake adapter. It serves POST /webhook and hands each accepted event
// to the orchestrator, so that the worker wakes up. The receiver verifies, decides and enqueues.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReceiver, type Receiver } from "../intake/receiver";
import type { IntakeRules } from "../intake/rules";
import type { Intake, Store } from "../ports";

const MAX_BODY_BYTES = 1_048_576;

export interface WebhookIntakeOptions {
  secret: string;
  rules: IntakeRules;
  /** The Store of the orchestrator. Its enqueue goes through the orchestrator, not to the Store directly. */
  store: Store;
  port: number;
  /** Default 127.0.0.1. Tailscale Funnel forwards to it. */
  host?: string;
}

export function createWebhookIntake(o: WebhookIntakeOptions): Intake {
  let server: Server | undefined;

  return {
    async start(onEvent) {
      if (server !== undefined) return;
      // The receiver calls enqueueEvent. Here that call hands the event to the orchestrator, which
      // enqueues it and wakes the worker. A repeated key is still a no-op there.
      const store: Store = {
        ...o.store,
        enqueueEvent: async (e) => {
          await onEvent(e);
          return true;
        },
      };
      const receiver = createReceiver({ secret: o.secret, rules: o.rules, store });

      const srv = createServer((req, res) => {
        void serve(receiver, req, res);
      });
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(o.port, o.host ?? "127.0.0.1", () => {
          srv.off("error", reject);
          resolve();
        });
      });
      server = srv;
    },

    async stop() {
      const srv = server;
      server = undefined;
      if (srv === undefined) return;
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
        srv.closeAllConnections();
      });
    },
  };
}

async function serve(receiver: Receiver, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (req.method !== "POST" || path !== "/webhook") {
    res.writeHead(404).end();
    return;
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(buf);
    }
    const out = await receiver.handle({ headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(out.status).end();
  } catch {
    res.writeHead(500).end();
  }
}
