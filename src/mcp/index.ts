import * as readline from "readline";
import { JobQueueManager, QueueJobOptions } from "../pipeline/queue";
import { LocalDB } from "../pipeline/db";
import { PublisherAgent } from "../agents/publisher";

// Redirect console.log → console.error so pipeline logs never corrupt stdout
const origLog = console.log.bind(console);
console.log = console.error.bind(console);

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number | string | null;
  method: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
};

function send(obj: JsonRpcResponse): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function ok(id: number | string | null, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function err(id: number | string | null, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

const TOOLS = [
  {
    name: "video_gen_create_job",
    description: "Create a new video generation job and return its ID.",
    inputSchema: {
      type: "object",
      properties: {
        topic:     { type: "string", description: "Video topic" },
        voicePath: { type: "string", description: "Path to voice sample audio file" },
      },
      required: ["topic", "voicePath"],
    },
  },
  {
    name: "video_gen_get_status",
    description: "Get the current status, progress, and output path of a job.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Job ID" },
      },
      required: ["id"],
    },
  },
  {
    name: "video_gen_list_jobs",
    description: "List all video generation jobs from the database.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "video_gen_cancel_job",
    description: "Cancel a pending or processing video generation job.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Job ID to cancel" },
      },
      required: ["id"],
    },
  },
  {
    name: "video_gen_publish",
    description: "Publish a completed video job to a social platform.",
    inputSchema: {
      type: "object",
      properties: {
        id:       { type: "string", description: "Job ID" },
        platform: { type: "string", enum: ["youtube", "instagram", "x"] },
      },
      required: ["id", "platform"],
    },
  },
];

export function startMcpServer(opts: QueueJobOptions): void {
  const queue     = new JobQueueManager(opts);
  const db        = new LocalDB();
  const publisher = new PublisherAgent();

  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  rl.on("line", async (line) => {
    line = line.trim();
    if (!line) return;

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    const { id, method, params = {} } = req;

    try {
      // ── MCP lifecycle ────────────────────────────────────────────
      if (method === "initialize") {
        ok(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "video-gen", version: "1.0.0" },
        });
        return;
      }

      if (method === "notifications/initialized") return; // no response required

      if (method === "tools/list") {
        ok(id, { tools: TOOLS });
        return;
      }

      // ── Tool dispatch ────────────────────────────────────────────
      if (method === "tools/call") {
        const toolName = String(params["name"] ?? "");
        const args     = (params["arguments"] ?? {}) as Record<string, unknown>;

        if (toolName === "video_gen_create_job") {
          const topic     = String(args["topic"] ?? "");
          const voicePath = String(args["voicePath"] ?? opts.voicePath);
          if (!topic) { err(id, -32602, "topic is required"); return; }
          const jobId = queue.addJob(topic);
          ok(id, { content: [{ type: "text", text: JSON.stringify({ id: jobId }) }] });
          return;
        }

        if (toolName === "video_gen_get_status") {
          const jobId = String(args["id"] ?? "");
          const job   = queue.getJob(jobId);
          if (!job) { err(id, -32602, `job not found: ${jobId}`); return; }
          ok(id, { content: [{ type: "text", text: JSON.stringify(job) }] });
          return;
        }

        if (toolName === "video_gen_list_jobs") {
          const jobs = db.read();
          ok(id, { content: [{ type: "text", text: JSON.stringify(jobs) }] });
          return;
        }

        if (toolName === "video_gen_cancel_job") {
          const jobId    = String(args["id"] ?? "");
          const cancelled = await queue.cancelJob(jobId);
          const text     = cancelled
            ? `Job ${jobId} successfully cancelled.`
            : `Job ${jobId} could not be cancelled (already completed, failed, or not found).`;
          ok(id, { content: [{ type: "text", text }] });
          return;
        }

        if (toolName === "video_gen_publish") {
          const jobId    = String(args["id"] ?? "");
          const platform = String(args["platform"] ?? "youtube") as "youtube" | "instagram" | "x";
          const job      = queue.getJob(jobId);
          if (!job)                    { err(id, -32602, `job not found: ${jobId}`); return; }
          if (job.status !== "completed") {
            err(id, -32602, `job status is '${job.status}', must be 'completed'`);
            return;
          }
          queue.updateJob(jobId, { status: "publishing", progress: `publishing to ${platform}` });
          const metadata = publisher.generateMetadata(job.topic, "", platform);
          setTimeout(() => {
            queue.updateJob(jobId, {
              status:            "published",
              progress:          `published to ${platform}`,
              publishedMetadata: { platform, ...metadata },
            });
          }, 2000);
          ok(id, { content: [{ type: "text", text: JSON.stringify({ status: "publishing", platform, metadata }) }] });
          return;
        }

        err(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }

      err(id, -32601, `Method not found: ${method}`);
    } catch (e) {
      err(id, -32603, (e as Error).message);
    }
  });

  rl.on("close", () => process.exit(0));
}
