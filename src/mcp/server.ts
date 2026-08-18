import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpToolSchemas, SessionDispatcher } from "../protocol.js";
export function createMcpServer(dispatcher = new SessionDispatcher()) {
  const server = new McpServer({
    name: "browser-audio-bridge",
    version: "0.1.0",
  });
  function register(
    name: string,
    description: string,
    schema: any,
    outputSchema: any,
  ) {
    server.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        outputSchema,
      },
      async (params: any) => {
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
                  error: error instanceof Error ? error.name : "Error",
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
  register(
    "start_session",
    "Start an owned Chromium speaking session",
    McpToolSchemas.start_session.input.shape,
    McpToolSchemas.start_session.output,
  );
  register(
    "observe_page",
    "Observe page state",
    McpToolSchemas.observe_page.input.shape,
    McpToolSchemas.observe_page.output,
  );
  register(
    "wait_for_question",
    "Wait for captured and completed question playback",
    McpToolSchemas.wait_for_question.input.shape,
    McpToolSchemas.wait_for_question.output,
  );
  register(
    "queue_microphone_audio",
    "Inject a WAV artifact path into the current turn",
    McpToolSchemas.queue_microphone_audio.input.shape,
    McpToolSchemas.queue_microphone_audio.output,
  );
  register(
    "speak_into_microphone",
    "Synthesize text with a configured provider",
    McpToolSchemas.speak_into_microphone.input.shape,
    McpToolSchemas.speak_into_microphone.output,
  );
  register(
    "transcribe_audio",
    "Transcribe an artifact with a configured provider",
    McpToolSchemas.transcribe_audio.input.shape,
    McpToolSchemas.transcribe_audio.output,
  );
  register(
    "wait_for_submission_result",
    "Wait for site upload and result",
    McpToolSchemas.wait_for_submission_result.input.shape,
    McpToolSchemas.wait_for_submission_result.output,
  );
  register(
    "finish_session",
    "Finish and report a session",
    McpToolSchemas.finish_session.input.shape,
    McpToolSchemas.finish_session.output,
  );
  return server;
}
export async function runMcpServer(
  onDispatcher?: (dispatcher: SessionDispatcher) => void,
  offlineProviders = false,
) {
  const transport = new StdioServerTransport();
  const dispatcher = new SessionDispatcher(offlineProviders);
  let resolveShutdown!: () => void;
  let rejectShutdown!: (cause: unknown) => void;
  const shutdown = new Promise<void>((resolve, reject) => {
    resolveShutdown = resolve;
    rejectShutdown = reject;
  });
  onDispatcher?.(dispatcher);
  transport.onclose = () => {
    dispatcher.close().then(resolveShutdown, rejectShutdown);
  };
  await createMcpServer(dispatcher).connect(transport);
  await shutdown;
}
