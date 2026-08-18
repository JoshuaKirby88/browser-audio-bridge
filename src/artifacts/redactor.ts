const DROP_HEADERS = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
]);
const DEFAULT_SECRET = /token|key|password|code|session/i;

export class SensitiveDataRedactor {
  constructor(private readonly extra: readonly RegExp[] = []) {}
  redactUrl(value: string): string {
    try {
      const url = new URL(value);
      if (url.username || url.password) {
        url.username = "[REDACTED]";
        url.password = "";
      }
      for (const key of [...url.searchParams.keys()])
        if (DEFAULT_SECRET.test(key) || this.extra.some((p) => p.test(key)))
          url.searchParams.set(key, "[REDACTED]");
      return url.toString();
    } catch {
      return this.redactText(value);
    }
  }
  redactHeaders(headers: Record<string, string>): Record<string, string> {
    return Object.fromEntries(
      Object.entries(headers)
        .filter(([k]) => !DROP_HEADERS.has(k.toLowerCase()))
        .map(([k, v]) => [
          k,
          this.secretKey(k) ? "[REDACTED]" : this.redactText(v),
        ]),
    );
  }
  redactText(value: string): string {
    return value.replace(
      /(token|api[_-]?key|password|session)(\s*[=:]\s*)[^\s&,]+/gi,
      "$1$2[REDACTED]",
    );
  }
  private secretKey(k: string) {
    return DEFAULT_SECRET.test(k) || this.extra.some((p) => p.test(k));
  }
}
