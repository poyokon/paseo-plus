import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import { defaultSources, sourceUrl } from "../../shared/design-inbox";
import { withAbort } from "../next-prompt/predictor";
import { DesignError } from "./completion";

const reserved = new BlockList();
for (const subnet of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20"]) {
  const [ip, bits] = subnet.split("/");
  reserved.addSubnet(ip, Number(bits), ip.includes(":") ? "ipv6" : "ipv4");
}

export function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !reserved.check(ip);
  return isIP(ip) === 6 && /^[23]/.test(ip) && !reserved.check(ip, "ipv6");
}

const trustedPages = new Set(defaultSources.map(source => source.url));
const fakeIP = new BlockList();
fakeIP.addSubnet("198.18.0.0", 15);

export function selectSourceAddress(url: URL, records: readonly { address: string }[]) {
  if (records.length && records.every(({ address }) => publicAddress(address))) return records[0].address;
  if (records.length && records.every(({ address }) => isIP(address) === 4 && fakeIP.check(address))) {
    if (trustedPages.has(url.href)) return records[0].address;
    throw new DesignError("自定义信源解析到 Fake-IP，已拦截。请为该域名配置真实公网解析");
  }
  throw new DesignError("域名解析到内网或保留地址，已拦截。请检查信源和 DNS 设置");
}

type Controller = { abort(): void; pause(): void; resume(): void; rawHeaders: string[] };
type Handler = {
  onRequestStart?(control: Controller): void;
  onResponseStart(control: Controller, code: number, headers: IncomingMessage["headers"], message: string): void;
  onResponseData(control: Controller, data: Buffer): void;
  onResponseEnd(control: Controller): void;
  onResponseError(control: Controller, error: Error): void;
  onConnect(abort: () => void): void;
  onHeaders(code: number, headers: Buffer[], resume: () => void, message: string): boolean;
  onData(data: Buffer): boolean;
  onComplete(headers: Buffer[]): void;
  onError(error: Error): void;
};

function pinnedDispatcher(url: URL, address: string, signal: AbortSignal) {
  return {
    dispatch(_: unknown, handler: Handler) {
      let body: IncomingMessage | undefined;
      let ended = false;
      const control: Controller = {
        abort: () => request.destroy(new Error("已取消")),
        pause: () => body?.pause(), resume: () => body?.resume(), rawHeaders: [],
      };
      const fail = (error: Error) => {
        if (ended) return;
        ended = true;
        if (handler.onRequestStart) handler.onResponseError(control, error);
        else handler.onError(error);
      };
      const request = get({
        hostname: address, port: url.port || 443, servername: url.hostname, rejectUnauthorized: true, agent: false, signal,
        path: url.pathname + url.search, headers: { Host: url.host, "Accept-Encoding": "identity", "User-Agent": "Paseo-Design/2" },
      }, response => {
        body = response;
        response.on("error", fail);
        control.rawHeaders = response.rawHeaders;
        const code = response.statusCode ?? 500;
        const message = response.statusMessage ?? "";
        if (handler.onRequestStart) handler.onResponseStart(control, code, response.headers, message);
        else if (!handler.onHeaders(code, response.rawHeaders.map(h => Buffer.from(h)), control.resume, message)) control.pause();
        response.on("data", (chunk: Buffer) => {
          if (handler.onRequestStart) handler.onResponseData(control, chunk);
          else if (!handler.onData(chunk)) control.pause();
        });
        response.on("end", () => {
          if (ended) return;
          ended = true;
          if (handler.onRequestStart) handler.onResponseEnd(control);
          else handler.onComplete([]);
        });
      });
      request.on("error", fail);
      if (handler.onRequestStart) handler.onRequestStart(control);
      else handler.onConnect(control.abort);
      return true;
    },
  };
}

export async function fetchText(input: string, signal: AbortSignal) {
  const url = new URL(sourceUrl.parse(input));
  const records = await withAbort(lookup(url.hostname, { all: true, order: "ipv4first" }), signal);
  const address = selectSourceAddress(url, records);
  const options = { redirect: "error" as const, signal: signal as NonNullable<RequestInit["signal"]>,
    dispatcher: pinnedDispatcher(url, address, signal) };
  const response = await fetch(url.href, options as unknown as RequestInit);
  if (!response.ok || !response.body || !/^(text\/|application\/(?:xhtml\+xml|xml))/i.test(response.headers.get("content-type") ?? "text/plain")) {
    await response.body?.cancel();
    throw new DesignError(response.ok ? "请使用可读取的文本或网页地址" : "信源访问失败，HTTP " + response.status);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2_000_000) throw new DesignError("信源正文超过大小限制");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally { await reader.cancel(); }
}

export function cleanBody(raw: string) {
  return raw.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|nav|svg|noscript|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<[^>]*>/g, " ").replace(/&(?:#\d+|#x[\da-f]+|[a-z]+);/gi, " ")
    .replace(/\s+/g, " ").trim().slice(0, 12000);
}
