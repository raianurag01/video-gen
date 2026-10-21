import * as readline from "readline";
import { buildCatalogue, describeTool, auditCatalogue, type McpTool } from "./schemaBudget";
import { assertPublishable } from "../pipeline/grounding";

// Redirect console.log → console.error so nothing corrupts the stdout JSON-RPC stream.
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

// MCP tools that drive the same style-engine API the dashboard uses, so an agent
// runs the exact flow a human does: draft → voice → style → render. Requires the
// Video Gen server to be running (set VIDEO_GEN_SERVER_URL to point elsewhere).
const FULL_TOOLS: McpTool[] = [
  {
    name: "video_gen_create_draft",
    description: "Create a script draft (three style-framework variants) from research text. Pass styleType up front so the script is written for that style from the start (single-narrator for presenter/whiteboard/typography, two-host dialogue for stock_footage) — omitting it defaults to typography/single-narrator. Returns draftId, topic, and variant ids.",
    inputSchema: {
      type: "object",
      properties: {
        researchText: { type: "string", description: "Research notes / source text to base the script on" },
        styleType: { type: "string", enum: ["presenter", "whiteboard", "typography", "stock_footage"], description: "Video style the script should be written for; shapes narrator mode and tone. Defaults to typography if omitted." },
      },
      required: ["researchText"],
    },
  },
  {
    name: "video_gen_get_draft",
    description: "Get a draft's full state: variants, audioStatus, visualConfig.styleType, styleSetupComplete, renderStatus.",
    inputSchema: { type: "object", properties: { draftId: { type: "string" } }, required: ["draftId"] },
  },
  {
    name: "video_gen_generate_voice",
    description: "Start ElevenLabs voiceover for a draft variant. Returns immediately; poll video_gen_audio_status until 'ready'.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: { type: "string" },
        variantId: { type: "string", description: "Which script variant to voice (see video_gen_get_draft variants)" },
        voiceId: { type: "string", description: "Optional ElevenLabs voice id; omit to use the draft's voice or the default" },
      },
      required: ["draftId", "variantId"],
    },
  },
  {
    name: "video_gen_audio_status",
    description: "Get voiceover status for a draft: 'idle' | 'generating' | 'ready'.",
    inputSchema: { type: "object", properties: { draftId: { type: "string" } }, required: ["draftId"] },
  },
  {
    name: "video_gen_recommend_style",
    description: "Ask the style director which style best fits the draft. Returns { styleId, rationale }. Styles: presenter, whiteboard, typography, stock_footage.",
    inputSchema: { type: "object", properties: { draftId: { type: "string" } }, required: ["draftId"] },
  },
  {
    name: "video_gen_configure_style",
    description: "Choose a style and lock its per-style plan so the draft is ready to render. For 'presenter' pass avatarId/voiceId (HeyGen) or rely on env defaults. Returns the generated plan.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: { type: "string" },
        styleType: { type: "string", enum: ["presenter", "whiteboard", "typography", "stock_footage"] },
        avatarId: { type: "string", description: "HeyGen avatar id (presenter only)" },
        voiceId: { type: "string", description: "HeyGen voice id (presenter only)" },
        themeColors: { type: "array", items: { type: "string" }, description: "Optional [bg, accent] hex colors" },
      },
      required: ["draftId", "styleType"],
    },
  },
  {
    name: "video_gen_render",
    description: "Render the draft's final video using its confirmed style. Returns immediately; poll video_gen_render_status.",
    inputSchema: { type: "object", properties: { draftId: { type: "string" } }, required: ["draftId"] },
  },
  {
    name: "video_gen_render_status",
    description: "Get render status for a draft: 'draft' | 'ready_to_render' | 'rendering' | 'done' | 'failed', plus renderPath when done.",
    inputSchema: { type: "object", properties: { draftId: { type: "string" } }, required: ["draftId"] },
  },
];

// Progressive disclosure: the listing an agent sees on every turn is the
// COMPACTED catalogue — enough to know a tool exists and how to call it. The
// full descriptions stay behind video_gen_describe, paid once at the moment an
// agent actually needs them rather than on every turn forever.
const { catalogue: TOOLS, beforeTokens, afterTokens } = buildCatalogue(FULL_TOOLS);

const DESCRIBE_TOOL: McpTool = {
  name: "video_gen_describe",
  description: "Get the full schema and usage notes for one tool by name.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  },
};

const WIRE_TOOLS: McpTool[] = [...TOOLS, DESCRIBE_TOOL];

/** Exported so a test can fail the build if the surface bloats. */
export function mcpCatalogueAudit() {
  return { ...auditCatalogue(WIRE_TOOLS), beforeTokens, afterTokens };
}

export function startMcpServer(): void {
  const BASE = (process.env.VIDEO_GEN_SERVER_URL ?? "http://localhost:3000").replace(/\/$/, "");

  async function api(pathname: string, method: "GET" | "POST", body?: unknown): Promise<any> {
    const res = await fetch(`${BASE}${pathname}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status} from ${pathname}`);
    return data;
  }

  // Each tool maps to the style-engine API. Errors bubble to the JSON-RPC catch.
  const handlers: Record<string, (a: Record<string, unknown>) => Promise<unknown>> = {
    async video_gen_create_draft(a) {
      const draft = await api("/api/jobs/draft-script", "POST", {
        researchText: String(a.researchText ?? ""),
        styleType: a.styleType,
      });
      return { draftId: draft.id, topic: draft.topic, styleType: draft.visualConfig?.styleType, variants: Object.keys(draft.variants ?? {}) };
    },
    async video_gen_get_draft(a) {
      return api(`/api/jobs/draft/${String(a.draftId)}`, "GET");
    },
    async video_gen_generate_voice(a) {
      return api("/api/jobs/generate-voice", "POST", {
        draftId: a.draftId, variantId: a.variantId, voiceId: a.voiceId,
      });
    },
    async video_gen_audio_status(a) {
      return api(`/api/jobs/audio-status/${String(a.draftId)}`, "GET");
    },
    async video_gen_recommend_style(a) {
      return api("/api/jobs/recommend-style", "POST", { draftId: a.draftId });
    },
    async video_gen_configure_style(a) {
      const themeColors = Array.isArray(a.themeColors) ? a.themeColors : ["#FFE31A", "#FFFFFF"];
      await api("/api/jobs/configure-visuals", "POST", {
        draftId: a.draftId, styleType: a.styleType, avatarId: null, themeColors,
      });
      const planResp = await api("/api/jobs/generate-style-plan", "POST", { draftId: a.draftId });
      const confirmBody: Record<string, unknown> = { draftId: a.draftId };
      if (a.styleType === "presenter") {
        confirmBody.plan = { styleId: "presenter", avatarId: a.avatarId, voiceId: a.voiceId };
      }
      const conf = await api("/api/jobs/confirm-style", "POST", confirmBody);
      return { styleType: a.styleType, status: conf.status, plan: planResp.plan };
    },
    async video_gen_render(a) {
      // The server refuses too; checking here gives the agent the reason before it polls.
      assertPublishable(await api(`/api/jobs/draft/${String(a.draftId)}`, "GET"));
      return api("/api/jobs/render-video", "POST", { draftId: a.draftId });
    },
    async video_gen_render_status(a) {
      return api(`/api/jobs/render-status/${String(a.draftId)}`, "GET");
    },
  };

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
          serverInfo: { name: "video-gen", version: "2.0.0" },
        });
        return;
      }

      if (method === "notifications/initialized") return; // no response required

      if (method === "tools/list") {
        ok(id, { tools: WIRE_TOOLS });
        return;
      }

      if (method === "tools/call") {
        const toolName = String(params["name"] ?? "");
        const args = (params["arguments"] ?? {}) as Record<string, unknown>;
        if (toolName === "video_gen_describe") {
          const name = String(args["name"] ?? "");
          ok(id, { content: [{ type: "text", text: describeTool(FULL_TOOLS, name) }] });
          return;
        }

        const handler = handlers[toolName];
        if (!handler) { err(id, -32601, `Unknown tool: ${toolName}`); return; }

        const result = await handler(args);
        ok(id, { content: [{ type: "text", text: JSON.stringify(result) }] });
        return;
      }

      err(id, -32601, `Method not found: ${method}`);
    } catch (e) {
      err(id, -32603, (e as Error).message);
    }
  });

  rl.on("close", () => process.exit(0));
}
