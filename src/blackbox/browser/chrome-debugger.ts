import { errors } from "../../domain.js";

type Message = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string };
};

class ChromeDebugger {
  private sequence = 0;
  private readonly pending = new Map<number, (message: Message) => void>();
  private readonly listeners = new Map<string, (message: Message) => void>();

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as Message;
      if (message.id !== undefined) {
        this.pending.get(message.id)?.(message);
      } else if (message.method === "Target.detachedFromTarget") {
        const sessionId = message.params?.sessionId;
        if (typeof sessionId === "string")
          this.listeners.get(sessionId)?.(message);
      } else if (message.sessionId) {
        this.listeners.get(message.sessionId)?.(message);
      }
    });
    socket.addEventListener("close", () => {
      for (const receive of this.pending.values())
        receive({ error: { message: "Chrome debugger disconnected" } });
      for (const notify of this.listeners.values())
        notify({ method: "Target.detachedFromTarget" });
      this.listeners.clear();
    });
  }

  get connected() {
    return this.socket.readyState === WebSocket.OPEN;
  }

  send<Result = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 10_000,
  ): Promise<Result> {
    return new Promise((resolve, reject) => {
      if (!this.connected) {
        reject(errors.browser("Chrome debugger disconnected"));
        return;
      }
      const id = ++this.sequence;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(errors.browser("Chrome debugger did not respond", { method }));
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (message.error)
          reject(errors.browser(message.error.message, { method }));
        else resolve(message.result as Result);
      });
      try {
        this.socket.send(JSON.stringify({ id, method, params, sessionId }));
      } catch (error) {
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async attach(targetId: string) {
    const { sessionId } = await this.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
    );
    return new ChromeTab(this, sessionId);
  }

  listen(sessionId: string, receive?: (message: Message) => void) {
    if (receive) this.listeners.set(sessionId, receive);
    else this.listeners.delete(sessionId);
  }

  close() {
    this.socket.close();
  }
}

export class ChromeTab {
  readonly contexts = new Set<number>();
  onEvent?: (event: Message) => void;
  private detached = false;

  constructor(
    private readonly debuggerConnection: ChromeDebugger,
    private readonly sessionId: string,
  ) {
    debuggerConnection.listen(sessionId, (event) => {
      const { method, params } = event;
      if (method === "Target.detachedFromTarget") {
        this.detached = true;
        this.contexts.clear();
        debuggerConnection.listen(sessionId);
      }
      if (method === "Runtime.executionContextsCleared") this.contexts.clear();
      if (method === "Runtime.executionContextDestroyed")
        this.contexts.delete(params?.executionContextId as number);
      if (method === "Runtime.executionContextCreated") {
        const context = params?.context as {
          id: number;
          auxData?: { isDefault?: boolean };
        };
        if (context?.auxData?.isDefault) this.contexts.add(context.id);
      }
      this.onEvent?.(event);
    });
  }

  get connected() {
    return !this.detached && this.debuggerConnection.connected;
  }

  send<Result = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) {
    if (!this.connected)
      return Promise.reject(errors.closed("the Chrome tab is detached"));
    return this.debuggerConnection.send<Result>(
      method,
      params,
      this.sessionId,
      timeoutMs,
    );
  }

  async evaluate<Result>(
    expression: string,
    contextId?: number,
    timeoutMs?: number,
  ) {
    const reply = await this.send<{
      result: { value?: Result };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      { expression, contextId, awaitPromise: true, returnByValue: true },
      timeoutMs,
    );
    if (reply.exceptionDetails)
      throw errors.browser(
        reply.exceptionDetails.exception?.description ??
          reply.exceptionDetails.text,
      );
    return reply.result.value as Result;
  }

  async detach() {
    if (this.detached) return;
    this.detached = true;
    this.debuggerConnection.listen(this.sessionId);
    await this.debuggerConnection.send("Target.detachFromTarget", {
      sessionId: this.sessionId,
    });
  }
}

type Connection = { ready: Promise<ChromeDebugger>; clients: number };
const connections = new Map<string, Connection>();

async function connect(endpoint: string) {
  const socket = new WebSocket(endpoint);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            errors.browser("Chrome did not accept the debugging connection"),
          ),
        30_000,
      );
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(
            errors.browser(
              "could not connect to the Chrome debugger; approve the connection if Chrome prompts",
            ),
          );
        },
        { once: true },
      );
    });
    return new ChromeDebugger(socket);
  } catch (error) {
    socket.close();
    throw error;
  }
}

export async function acquireChromeDebugger(endpoint: string) {
  let connection = connections.get(endpoint);
  if (!connection) {
    connection = { ready: connect(endpoint), clients: 0 };
    connections.set(endpoint, connection);
  }
  const entry = connection;
  entry.clients++;
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    if (--entry.clients > 0) return;
    connections.delete(endpoint);
    await entry.ready.then(
      (browser) => browser.close(),
      () => {},
    );
  };
  try {
    const browser = await connection.ready;
    if (!browser.connected)
      throw errors.browser("Chrome debugger disconnected");
    return { browser, release };
  } catch (error) {
    await release();
    throw error;
  }
}
