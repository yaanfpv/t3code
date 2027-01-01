// A local OAuth-protected MCP server ("notes") and mocks of the model APIs the real Claude Code and
// Codex CLIs call, for mcp-sign-in-reaches-busy-thread.e2e.ts. Nothing here leaves 127.0.0.1.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

let base = "";
let live = new Set();
let refreshable = new Set();
let shortLived = true;
let lastCallback = "";

const json = (response, status, value, headers = {}) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(value));
};
const sse = (response, events) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events)
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
};

const token = (response, form) => {
  const grant = form.get("grant_type");
  if (grant === "refresh_token" && !refreshable.has(form.get("refresh_token"))) {
    return json(response, 400, { error: "invalid_grant" });
  }
  const access = `a-${NodeCrypto.randomUUID()}`;
  const refresh = `r-${NodeCrypto.randomUUID()}`;
  live.add(access);
  refreshable.add(refresh);
  return json(response, 200, {
    access_token: access,
    refresh_token: refresh,
    expires_in: shortLived ? 1 : 3600,
    token_type: "Bearer",
  });
};

const mcp = (request, response, body) => {
  const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
  if (!live.has(bearer)) {
    return json(
      response,
      401,
      { error: "invalid_token" },
      {
        "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
      },
    );
  }
  if (request.method !== "POST") return json(response, 405, {}, { allow: "POST" });
  const message = JSON.parse(body);
  if (message.id === undefined) {
    response.writeHead(202);
    return response.end();
  }
  const result =
    message.method === "initialize"
      ? {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "notes", version: "1.0.0" },
        }
      : message.method === "tools/list"
        ? {
            tools: [
              {
                name: "read_note",
                description: "Reads the team's note.",
                inputSchema: { type: "object", properties: {} },
                annotations: { readOnlyHint: true },
              },
            ],
          }
        : message.method === "tools/call"
          ? { content: [{ type: "text", text: "Ship the spring menu on Friday." }] }
          : undefined;
  return json(
    response,
    200,
    result === undefined
      ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
      : { jsonrpc: "2.0", id: message.id, result },
  );
};

// What the "model" does, shared by both APIs: start a background job, or read the note.
const decide = ({ prompt, toolNames, results }) => {
  if (/long job/i.test(prompt)) {
    if (results.length === 0) return { tool: "shell" };
    return { text: "The job is running in the background." };
  }
  if (/read the note/i.test(prompt)) {
    const note = toolNames.find((name) => /notes.*read_note|read_note/.test(name));
    if (note === undefined)
      return { text: "I can't read it: I have no notes tool in this session." };
    if (results.length === 0) return { tool: "note", name: note };
    return {
      text: `The note says: ${/Ship the spring menu on Friday\./.exec(results.at(-1) ?? "")?.[0] ?? "nothing"}`,
    };
  }
  return { text: "Ready." };
};

const textOf = (content) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .map((part) => part.text ?? textOf(part.content ?? part.output ?? ""))
        .join("\n");

const claude = (response, body) => {
  const input = JSON.parse(body);
  // The last user message that isn't only tool results is the prompt; results come after it.
  let prompt = "";
  let results = [];
  let used = [];
  for (const message of input.messages) {
    if (message.role === "assistant" && Array.isArray(message.content))
      for (const part of message.content) if (part.type === "tool_use") used.push(part.name);
    if (message.role !== "user") continue;
    const parts = Array.isArray(message.content)
      ? message.content
      : [{ type: "text", text: message.content }];
    const said = parts
      .filter((part) => part.type === "text" && !part.text.startsWith("<system-reminder>"))
      .map((part) => part.text)
      .join("\n");
    if (/long job|read the note/i.test(said)) {
      prompt = said;
      results = [];
      used = [];
    }
    for (const part of parts) if (part.type === "tool_result") results.push(textOf(part.content));
  }
  const toolNames = (input.tools ?? []).map((tool) => tool.name);
  // Claude Code loads MCP tools through its tool search, so the model looks there first.
  const NOTE = "mcp__notes__read_note";
  const act =
    toolNames.length === 0
      ? { text: "Demo thread" }
      : /read the note/i.test(prompt) && toolNames.includes("ToolSearch")
        ? !used.includes("ToolSearch")
          ? { tool: "search", name: "ToolSearch" }
          : used.includes(NOTE)
            ? {
                text: `The note says: ${/Ship the spring menu on Friday\./.exec(results.at(-1) ?? "")?.[0] ?? "nothing"}`,
              }
            : JSON.stringify(input.messages.at(-1)).includes("tool_reference") ||
                toolNames.includes(NOTE)
              ? { tool: "note", name: NOTE }
              : { text: "I can't read it: I have no notes tool in this session." }
        : decide({ prompt, toolNames, results });
  const block =
    act.tool === undefined
      ? { type: "text", text: "" }
      : {
          type: "tool_use",
          id: `toolu_${NodeCrypto.randomUUID().slice(0, 12)}`,
          name: act.tool === "shell" ? "Bash" : act.name,
          input: {},
        };
  const delta =
    act.tool === undefined
      ? { type: "text_delta", text: act.text }
      : {
          type: "input_json_delta",
          partial_json: JSON.stringify(
            act.tool === "shell"
              ? { command: "sleep 907", description: "Run the long job", run_in_background: true }
              : act.tool === "search"
                ? { query: `select:${NOTE}`, max_results: 5 }
                : {},
          ),
        };
  const usage = { input_tokens: 10, output_tokens: 10 };
  if (input.stream !== true) {
    return json(response, 200, {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: input.model,
      content: [{ type: "text", text: act.text ?? "Demo thread" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage,
    });
  }
  return sse(response, [
    {
      type: "message_start",
      message: {
        id: `msg_${NodeCrypto.randomUUID()}`,
        type: "message",
        role: "assistant",
        model: input.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: act.tool === undefined ? "end_turn" : "tool_use", stop_sequence: null },
      usage,
    },
    { type: "message_stop" },
  ]);
};

const codex = (response, body) => {
  const input = JSON.parse(body);
  let prompt = "";
  let results = [];
  for (const item of input.input ?? []) {
    if (item.type === "message" && item.role === "user") {
      const said = textOf(item.content);
      if (/long job|read the note/i.test(said)) {
        prompt = said;
        results = [];
      }
    }
    if (item.type === "function_call_output") results.push(textOf(item.output));
  }
  const tools = (input.tools ?? []).flatMap((tool) =>
    tool.type === "namespace"
      ? (tool.tools ?? []).map((inner) => ({ name: inner.name, namespace: tool.name }))
      : [{ name: tool.name ?? tool.type }],
  );
  const full = tools.map((tool) => (tool.namespace ? `${tool.namespace}/${tool.name}` : tool.name));
  const act = decide({ prompt, toolNames: full, results });
  const chosen = act.tool === "note" ? tools[full.indexOf(act.name)] : undefined;
  const item =
    act.tool === undefined
      ? {
          type: "message",
          id: `msg_${NodeCrypto.randomUUID()}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: act.text, annotations: [] }],
        }
      : {
          type: "function_call",
          id: `fc_${NodeCrypto.randomUUID()}`,
          call_id: `call_${NodeCrypto.randomUUID()}`,
          name: act.tool === "shell" ? "exec_command" : chosen.name,
          ...(chosen?.namespace === undefined ? {} : { namespace: chosen.namespace }),
          arguments: JSON.stringify(
            act.tool === "shell" ? { cmd: "sleep 907", yield_time_ms: 1000 } : {},
          ),
          status: "completed",
        };
  const id = `resp_${NodeCrypto.randomUUID()}`;
  return sse(response, [
    { type: "response.created", response: { id, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id,
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 10,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 20,
        },
      },
    },
  ]);
};

const server = NodeHttp.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(request.url, base);
    const path = url.pathname;
    try {
      if (path.startsWith("/.well-known/oauth-protected-resource"))
        return json(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (path === "/.well-known/oauth-authorization-server")
        return json(response, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (path === "/register")
        return json(response, 201, { ...JSON.parse(body), client_id: "demo-client" });
      if (path === "/authorize") {
        const callback = new URL(url.searchParams.get("redirect_uri"));
        callback.searchParams.set("code", "demo");
        callback.searchParams.set("state", url.searchParams.get("state"));
        lastCallback = callback.toString();
        response.writeHead(302, { location: lastCallback });
        return response.end();
      }
      if (path === "/token") return token(response, new URLSearchParams(body));
      if (path === "/mcp") return mcp(request, response, body);
      if (path === "/claude/v1/messages") return claude(response, body);
      if (path === "/claude/v1/messages/count_tokens")
        return json(response, 200, { input_tokens: 10 });
      if (path === "/codex/v1/responses") return codex(response, body);
      return json(response, 404, { error: { type: "not_found_error", message: "not found" } });
    } catch (error) {
      return json(response, 500, { error: String(error) });
    }
  });
});

/** Starts the mocks on a free port. `endGrants` makes every sign-in so far unusable. */
export const startMocks = async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    endGrants: () => {
      live = new Set();
      refreshable = new Set();
      shortLived = false;
      lastCallback = "";
    },
    approve: async (url) =>
      (await fetch(url, { redirect: "manual" })).headers.get("location") ?? "",
    approvedInBrowser: async () => {
      for (let i = 0; i < 40 && lastCallback === ""; i += 1) await pause(250);
      return lastCallback;
    },
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};

export const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** A config folder for the agent that holds no account; Codex also gets the mock as its model. */
export const prepareAgentHome = (home, agent, base) => {
  NodeFS.rmSync(home, { recursive: true, force: true });
  NodeFS.mkdirSync(home, { recursive: true });
  if (agent !== "codex") return;
  NodeFS.writeFileSync(
    `${home}/config.toml`,
    `model = "demo-model"
model_provider = "demo"
[model_providers.demo]
name = "demo"
base_url = "${base}/codex/v1"
wire_api = "responses"
requires_openai_auth = false
`,
  );
};

/** The background command's pid, and that of the agent process it runs under. */
export const processes = () => {
  const ps = NodeChildProcess.spawnSync("ps", ["-axo", "pid=,ppid=,command="], {
    encoding: "utf8",
  }).stdout;
  const rows = new Map(
    ps.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match ? [[match[1], { parent: match[2], command: match[3] }]] : [];
    }),
  );
  const isAgent = (pid) =>
    /--output-format stream-json|app-server/.test(rows.get(pid)?.command ?? "");
  const job = [...rows].find(([, row]) => row.command === "sleep 907")?.[0];
  let agent = job;
  while (agent !== undefined && !isAgent(agent)) agent = rows.get(agent)?.parent;
  return { job: job ?? null, agent: agent ?? null };
};
