import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  type BlackboxToolName,
  BlackboxSessionDispatcher,
} from "../blackbox/protocol.js";

type Dispatcher = {
  dispatch(command: {
    method: string;
    params?: Record<string, unknown>;
  }): Promise<unknown>;
  close(reason?: import("../domain.js").HarnessError): Promise<void>;
};

export function createMcpServer(
  dispatcher: Dispatcher = new BlackboxSessionDispatcher(),
) {
  const server = new McpServer({
    name: "browser-audio-bridge",
    version: "0.1.0",
  });
  const entries: [BlackboxToolName, string][] = [
    ["start_session", "Start an isolated black-box Chromium audio session"],
    ["observe_page", "Observe accessible page state"],
    ["act_on_page", "Perform a generic page action"],
    ["wait_for_page", "Wait for a generic page condition"],
    ["capture_site_audio", "Capture the next rendered speaker clip"],
    [
      "inject_microphone_audio",
      "Play a WAV in real time into native microphone input",
    ],
    [
      "speak_into_microphone",
      "Synthesize and play speech using configured provider",
    ],
    [
      "transcribe_audio",
      "Transcribe a captured artifact using configured provider",
    ],
    ["finish_session", "Finish session and return evidence report"],
  ];
  for (const [name, description] of entries) {
    server.registerTool(
      name,
      {
        description,
        // The MCP SDK currently requires Zod shapes. These deliberately only
        // preserve the transport object; Effect Schema owns domain decoding.
        inputSchema: mcpAdapterSchemas[name],
        outputSchema: z.object({}).passthrough(),
      },
      async (params: Record<string, unknown>) =>
        toolResult(dispatcher, name, params),
    );
  }
  return server;
}

const unknown = () => z.unknown();
const transportObject = (shape: Record<string, z.ZodTypeAny>) =>
  z.object(shape).passthrough();
const mcpAdapterSchemas: Record<BlackboxToolName, z.ZodTypeAny> = {
  start_session: transportObject({
    url: unknown(),
    artifactRoot: unknown(),
    timeoutMs: unknown().optional(),
    additionalMicrophoneOrigins: unknown().optional(),
  }),
  observe_page: transportObject({ sessionId: unknown() }),
  act_on_page: transportObject({ sessionId: unknown(), action: unknown() }),
  wait_for_page: transportObject({
    sessionId: unknown(),
    condition: unknown(),
    timeoutMs: unknown().optional(),
  }),
  capture_site_audio: transportObject({
    sessionId: unknown(),
    options: unknown().optional(),
  }),
  inject_microphone_audio: transportObject({
    sessionId: unknown(),
    input: unknown(),
  }),
  speak_into_microphone: transportObject({
    sessionId: unknown(),
    text: unknown(),
  }),
  transcribe_audio: transportObject({
    sessionId: unknown(),
    artifactId: unknown(),
  }),
  finish_session: transportObject({ sessionId: unknown() }),
};

async function toolResult(
  dispatcher: Dispatcher,
  method: string,
  params: Record<string, unknown>,
) {
  try {
    const data = await dispatcher.dispatch({ method, params });
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data) }],
      structuredContent: data as Record<string, unknown>,
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            error:
              (error as { _tag?: string })?._tag ??
              (error instanceof Error ? error.name : "Error"),
            message: error instanceof Error ? error.message : String(error),
            context: (error as { context?: unknown })?.context ?? {},
          }),
        },
      ],
    };
  }
}

export async function createControlledMcpServer(dispatcher?: Dispatcher) {
  return (await import("../controlled-site/mcp.js")).createControlledMcpServer(
    dispatcher,
  );
}

export async function runMcpServer(
  onDispatcher?: (dispatcher: Dispatcher) => void,
  offlineProviders = false,
  mode: "blackbox" | "controlled" = "blackbox",
) {
  if (mode === "controlled") {
    return (await import("../controlled-site/mcp.js")).runControlledMcpServer(
      onDispatcher,
      offlineProviders,
    );
  }
  const transport = new StdioServerTransport();
  const dispatcher = new BlackboxSessionDispatcher(offlineProviders);
  let done!: () => void, fail!: (e: unknown) => void;
  const shutdown = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  onDispatcher?.(dispatcher);
  transport.onclose = () => {
    dispatcher.close().then(done, fail);
  };
  await createMcpServer(dispatcher).connect(transport);
  await shutdown;
}
