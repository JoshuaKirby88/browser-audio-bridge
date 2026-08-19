import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpToolSchemas, SessionDispatcher } from "../protocol.js";
import type { HarnessError } from "../domain.js";

type Dispatcher = {
  dispatch(command: {
    method: string;
    params?: Record<string, unknown>;
  }): Promise<unknown>;
  close(reason?: HarnessError): Promise<void>;
};
export function createControlledMcpServer(
  dispatcher: Dispatcher = new SessionDispatcher(),
) {
  const server = new McpServer({
    name: "browser-audio-bridge-controlled",
    version: "0.1.0",
  });
  const entries: [keyof typeof McpToolSchemas, string][] = [
    ["start_session", "Start controlled session"],
    ["observe_page", "Observe page"],
    ["wait_for_question", "Wait for question"],
    ["queue_microphone_audio", "Queue synthetic audio"],
    ["speak_into_microphone", "Synthesize answer"],
    ["transcribe_audio", "Transcribe artifact"],
    ["wait_for_submission_result", "Wait for submission"],
    ["finish_session", "Finish session"],
  ];
  for (const [name, description] of entries) {
    const schemas = McpToolSchemas[name];
    server.registerTool(
      name,
      {
        description,
        inputSchema: schemas.input.shape,
        outputSchema: schemas.output,
      },
      async (params: Record<string, unknown>) => {
        try {
          const data = await dispatcher.dispatch({ method: name, params });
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
                  error: (error as { _tag?: string })?._tag ?? "Error",
                  message:
                    error instanceof Error ? error.message : String(error),
                }),
              },
            ],
          };
        }
      },
    );
  }
  return server;
}
export async function runControlledMcpServer(
  onDispatcher?: (dispatcher: Dispatcher) => void,
  offlineProviders = false,
) {
  const transport = new StdioServerTransport(),
    dispatcher = new SessionDispatcher(offlineProviders);
  let done!: () => void, fail!: (e: unknown) => void;
  const shutdown = new Promise<void>((resolve, reject) => {
    done = resolve;
    fail = reject;
  });
  onDispatcher?.(dispatcher);
  transport.onclose = () => {
    dispatcher.close().then(done, fail);
  };
  await createControlledMcpServer(dispatcher).connect(transport);
  await shutdown;
}
