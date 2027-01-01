// Runs the real Claude Code or Codex CLI (on PATH) against local mocks, so it needs no account:
//   vp run scenarios:prove scripts/scenarios/mcp-sign-in-reaches-busy-thread.e2e.ts --base main
// Set T3_PROOF_AGENT=codex for Codex. Local OAuth server, model mocks: mcp-sign-in-mocks.mjs.
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { pause, prepareAgentHome, processes, startMocks } from "./mcp-sign-in-mocks.mjs";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const AGENT = process.env.T3_PROOF_AGENT === "codex" ? "codex" : "claudeAgent";
const MODEL = AGENT === "codex" ? "demo-model" : "claude-haiku-4-5";
const HOME = `${T3_HOME}/agent-home`;

test("a busy thread takes a sign-in that had run out", WEB, async ({ t3, app, screen }) => {
  const mocks = await startMocks();
  const MOCKS = mocks.base;
  try {
    prepareAgentHome(HOME, AGENT, MOCKS);
    const project = await t3.project("bakery-site");
    const server = McpServerName.make("notes");
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({
          patch: {
            mcpServers: {
              [server]: {
                enabled: true,
                transport: { type: "http", url: `${MOCKS}/mcp`, headers: [] },
              },
            },
          },
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: ProviderInstanceId.make(AGENT),
            instance: {
              driver: ProviderDriverKind.make(AGENT),
              enabled: true,
              environment:
                AGENT === "codex"
                  ? []
                  : [
                      { name: "ANTHROPIC_BASE_URL", value: `${MOCKS}/claude`, sensitive: false },
                      { name: "ANTHROPIC_API_KEY", value: "demo", sensitive: false },
                      {
                        name: "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
                        value: "1",
                        sensitive: false,
                      },
                    ],
              config: { homePath: HOME, customModels: [MODEL] },
            },
          },
        });
        // Signed in once through T3, then the server ends that sign-in and T3 notices.
        const started = yield* client["mcpGateway.signIn.start"]({ server });
        const callbackUrl = yield* Effect.promise(() => mocks.approve(started.authorizationUrl));
        yield* client["mcpGateway.signIn.complete"]({ server, callbackUrl });
        mocks.endGrants();
        yield* Effect.sleep("1500 millis");
        yield* client["mcpGateway.servers"]({});
      }).pipe(Effect.scoped),
    );

    const { cli } = makeState(T3_HOME);
    const turn = (args: ReadonlyArray<string>) => runPromise(cli(["thread", ...args, "--json"]));
    const opened = await turn([
      "start",
      project,
      "Start the long job",
      "--title",
      "Spring menu",
      "--provider",
      AGENT,
      "--model",
      MODEL,
    ]);
    const { threadId } = JSON.parse(opened.stdout) as { threadId: string };

    await t3.open({ threadId });
    await screen.getByText("The job is running in the background.").waitFor();
    const before = processes();
    await t3.open("/settings/tools");
    await screen.getByText("Needs attention").waitFor();
    await app.screenshot("1-asks-for-a-sign-in");

    const buttons = screen.getByRole("button", "Sign in to notes");
    // Codex's card names a provider thread T3 has not saved, so it signs in from the list.
    await (AGENT === "codex" ? buttons.last() : buttons.first()).tap();
    await screen.getByRole("button", "Open sign-in page").tap();
    const callback = await mocks.approvedInBrowser();
    await screen.getByRole("textbox", "Address of the page your browser opened").fill(callback);
    await screen.getByRole("button", "Finish sign-in").tap();
    await screen.getByText("Signed in to notes").waitFor();
    await app.screenshot("2-just-signed-in");

    await turn(["send", threadId, "Read the note"]);
    await t3.open({ threadId });
    await screen.getByText(/The note says|no notes tool/).waitFor();
    await app.screenshot("3-thread-after-the-next-message");
    const read = await screen
      .getByText("The note says: Ship the spring menu on Friday.")
      .isVisible();

    await t3.open("/settings/tools");
    await screen.getByText("notes").first().waitFor();
    await pause(1500);
    await app.screenshot("4-tools-after-the-next-message");
    const asksAgain = await screen.getByText("Needs attention").isVisible();
    const after = processes();
    expect(before.job === null || before.agent === null).toBe(false);
    expect({ read, asksAgain, ...after }).toEqual({ read: true, asksAgain: false, ...before });
  } finally {
    mocks.close();
  }
});
