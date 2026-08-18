import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const stateRoot = process.env.FIXTURE_STATE_DIR ?? join(root, ".runtime");
const uploads = new Map();
function wav(frequency) {
  const rate = 48000,
    n = rate;
  const out = Buffer.alloc(44 + n * 2);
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
  for (let i = 0; i < n; i++)
    out.writeInt16LE(
      Math.round(Math.sin((2 * Math.PI * frequency * i) / rate) * 0.25 * 32767),
      44 + i * 2,
    );
  return out;
}
await mkdir(stateRoot, { recursive: true, mode: 0o700 });
await Promise.all([
  writeFile(join(stateRoot, "question-1.wav"), wav(330), { mode: 0o600 }),
  writeFile(join(stateRoot, "question-2.wav"), wav(370), { mode: 0o600 }),
]);
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".wav": "audio/wav",
};
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST" && url.pathname.startsWith("/upload/")) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      const id = url.pathname.split("/").at(-1);
      uploads.set(id, body);
      await mkdir(join(stateRoot, "uploads"), { recursive: true, mode: 0o700 });
      await writeFile(join(stateRoot, "uploads", `${id}.webm`), body, {
        mode: 0o600,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          id,
          bytes: body.length,
          url: `/uploaded/${id}`,
        }),
      );
      return;
    }
    if (url.pathname.startsWith("/uploaded/")) {
      const body = uploads.get(url.pathname.split("/").at(-1));
      if (!body) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "audio/webm" });
      res.end(body);
      return;
    }
    const requested =
      url.pathname === "/" ? "/public/index.html" : url.pathname;
    const question = /^\/public\/(question-[12]\.wav)$/.exec(requested);
    const path = question
      ? join(stateRoot, question[1])
      : join(root, requested);
    if (!path.startsWith(root) && !path.startsWith(stateRoot)) {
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
const port = Number(process.env.FIXTURE_PORT ?? 0);
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  process.stdout.write(
    JSON.stringify({ url: `http://127.0.0.1:${address.port}` }) + "\n",
  );
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => server.close(() => process.exit(0)));
