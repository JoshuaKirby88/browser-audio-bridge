import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".wav": "audio/wav",
};

function wav(frequencies) {
  const rate = 48000,
    n = typeof frequencies === "number" ? rate : Math.round(rate * 1.1),
    out = Buffer.alloc(44 + n * 2);
  out.write("RIFF");
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const section =
        typeof frequencies === "number"
          ? 0
          : Math.min(2, Math.floor(i / (rate * 0.4))),
      local = i - Math.floor(section * rate * 0.4),
      active = typeof frequencies === "number" || local < rate * 0.3,
      frequency =
        typeof frequencies === "number" ? frequencies : frequencies[section];
    out.writeInt16LE(
      active
        ? Math.round(
            Math.sin((2 * Math.PI * frequency * local) / rate) *
              (typeof frequencies === "number" ? 0.25 : 0.3) *
              32767,
          )
        : 0,
      44 + i * 2,
    );
  }
  return out;
}

export async function startSpeakingFixture(options = {}) {
  const mode = options.mode ?? "blackbox",
    ownedState = !options.stateRoot;
  const questions =
    options.questions ??
    (mode === "controlled"
      ? [330, 370]
      : [
          [440, 554, 659],
          [784, 880, 988],
        ]);
  const stateRoot =
    options.stateRoot ??
    (await mkdtemp(join(tmpdir(), "browser-audio-fixture-")));
  const uploads = new Map();
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await Promise.all([
    writeFile(join(stateRoot, "question-1.wav"), wav(questions[0]), {
      mode: 0o600,
    }),
    writeFile(join(stateRoot, "question-2.wav"), wav(questions[1]), {
      mode: 0o600,
    }),
  ]);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "POST" && url.pathname.startsWith("/upload/")) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks),
          id = url.pathname.split("/").at(-1);
        uploads.set(id, Buffer.from(body));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, id, bytes: body.length }));
        return;
      }
      if (mode === "controlled" && url.pathname.startsWith("/uploaded/")) {
        const body = uploads.get(url.pathname.split("/").at(-1));
        if (!body) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "audio/webm" });
        res.end(body);
        return;
      }
      if (url.pathname.startsWith("/uploaded/")) {
        res.writeHead(404).end();
        return;
      }
      const requested =
        url.pathname === "/" ? "/public/index.html" : url.pathname;
      const question = /^\/public\/(question-[12]\.wav)$/.exec(requested);
      const controlledAsset =
        mode === "controlled" &&
        (requested === "/public/index.html" || requested === "/public/app.js");
      const path = question
        ? join(stateRoot, question[1])
        : controlledAsset
          ? join(root, "controlled", requested.split("/").at(-1))
          : join(root, requested);
      if (
        !resolve(path).startsWith(resolve(root)) &&
        !resolve(path).startsWith(resolve(stateRoot))
      ) {
        res.writeHead(403).end();
        return;
      }
      const body = await readFile(path);
      res.writeHead(200, {
        "content-type": mime[extname(path)] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(body);
    } catch (error) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end(String(error));
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolveListen);
  });
  const address = server.address(),
    url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    stateDirectory: stateRoot,
    getUploads: () =>
      new Map([...uploads].map(([id, bytes]) => [id, Buffer.from(bytes)])),
    close: async () => {
      await new Promise((resolveClose) => server.close(resolveClose));
      if (ownedState) await rm(stateRoot, { recursive: true, force: true });
    },
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const fixture = await startSpeakingFixture({
    port: Number(process.env.FIXTURE_PORT ?? 0),
    stateRoot: process.env.FIXTURE_STATE_DIR,
    mode: process.env.FIXTURE_MODE ?? "blackbox",
  });
  process.stdout.write(JSON.stringify({ url: fixture.url }) + "\n");
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      void fixture.close().finally(() => process.exit(0));
    });
}
