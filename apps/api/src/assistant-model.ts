import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { DomainError } from "@qintopia/contracts";
import { SseDecoder } from "../../../packages/contracts/src/sse.ts";
import { abortable, AssistantFailure } from "./assistant-lifetime.ts";
import { diagnosedModelFailure, upstreamModelFailure, type ModelDiagnosticContext } from "./assistant-model-diagnostics.ts";
export { modelFailureDiagnostic } from "./assistant-model-diagnostics.ts";

export const aiError = (message: string) => new DomainError("VALIDATION_ERROR", message, 400);
export function encryptionKey(): Buffer {
  const source = process.env.AI_SETTINGS_ENCRYPTION_KEY ?? "";
  const key = Buffer.from(source, "base64");
  if (key.length !== 32 || key.toString("base64") !== source) throw aiError("AI 密钥保护尚未配置，请管理员联系部署人员设置服务端加密密钥。");
  return key;
}
export function keyReady(): boolean { try { encryptionKey(); return true; } catch { return false; } }
export function encryptKey(value: string): string {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from("qintopia:ai:installation:v1"));
  return ["v1", iv.toString("base64"), Buffer.concat([cipher.update(value, "utf8"), cipher.final()]).toString("base64"), cipher.getAuthTag().toString("base64")].join(".");
}
export function decryptKey(value: string): string {
  try {
    const [version, iv, content, tag] = value.split(".");
    if (version !== "v1" || !iv || !content || !tag) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64"));
    decipher.setAAD(Buffer.from("qintopia:ai:installation:v1"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(content, "base64")), decipher.final()]).toString("utf8");
  } catch { throw aiError("AI 凭证无法解密，请核对服务端加密密钥或重新保存模型凭证。"); }
}
export function normalizeBaseUrl(input: string): string {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw aiError("请填写有效的 HTTPS Base URL。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || input.length > 2048)
    throw aiError("Base URL 必须是 HTTPS 地址，不能包含凭证、查询参数或片段。");
  if (url.pathname.endsWith("/chat/completions")) throw aiError("请填写 API 根地址（通常以 /v1 结尾），不要包含 /chat/completions。");
  return url.toString().replace(/\/+$/, "");
}
export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && [0, 168].includes(b))
      || (a === 198 && [18, 19, 51].includes(b)) || (a === 203 && b === 0));
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    // Native global unicast only; deny mapped/translation/tunnel and special-use prefixes.
    return /^[23][0-9a-f]{3}:/.test(lower) && !/^(2001:|2002:|3fff:)/.test(lower);
  }
  return false;
}
export async function resolvePublicEndpoint(baseUrl: string, signal?: AbortSignal) {
  const url = new URL(normalizeBaseUrl(baseUrl) + "/chat/completions");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await abortable(Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AssistantFailure("AI_DNS_TIMEOUT", "模型服务域名解析超时。")), 5000); })
    ]), signal);
    if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw aiError("模型服务必须使用公网地址，不能连接内网或本机服务。");
    return { url, address: addresses[0]! };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new AssistantFailure("AI_DNS_FAILED", "无法解析模型服务地址，请检查 Base URL。");
  } finally { clearTimeout(timer); }
}
export type ModelMessage = { role: "system" | "user" | "assistant" | "tool"; content: string | null; image?: string; reasoning_content?: string; tool_calls?: ModelToolCall[]; tool_call_id?: string };
export type ModelToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ModelTool = { type: "function"; function: { name: string; description: string; parameters: object } };
export interface ModelInput { baseUrl: string; apiKey: string; model: string; messages: ModelMessage[]; tools: ModelTool[]; toolChoice?: string; maxTokens?: number; signal?: AbortSignal; onDelta?: (text: string) => Promise<void>; onProgress?: () => void | Promise<void> }
export type ModelResponse = { content: string | null; reasoning_content?: string; tool_calls?: ModelToolCall[]; finishReason?: string };
export type ModelTransport = (input: ModelInput) => Promise<ModelResponse>;

const MAX_MODEL_TEXT = 12000;
type ProtocolReason = "JSON" | "SSE" | "CHOICES" | "DELTA" | "CONTENT" | "REASONING_CONTENT" | "TOOL_CALLS" | "CONTENT_TYPE" | "UTF8" | "AFTER_DONE" | "EMPTY" | "LIMIT";
const invalidResponse = (reason: ProtocolReason) => diagnosedModelFailure(`AI_INVALID_RESPONSE_${reason}`, "模型返回了不完整或不兼容的内容，未能完成本次回答。",
  { category: "protocol", reason: `响应结构校验失败：${reason}。` });
function invalidFinish(finish: unknown): AssistantFailure {
  // Never incorporate an arbitrary upstream finish value into logs or an Error.
  const reason = typeof finish === "string" && ["length", "content_filter", "aborted", "insufficient_system_resource"].includes(finish) ? finish.toUpperCase() : finish == null ? "MISSING" : "OTHER";
  return diagnosedModelFailure(`AI_INVALID_RESPONSE_FINISH_${reason}`, "模型返回了不完整的回答，未能正常完成。",
    { category: reason === "CONTENT_FILTER" ? "content_filter" : reason === "LENGTH" ? "context_limit" : "protocol", reason: `响应结束状态未通过校验：${reason}。` });
}
function validateMessage(message: { content: string | null; reasoning_content?: unknown; tool_calls?: ModelToolCall[] }, finish: unknown): ModelResponse {
  if (!["stop", "tool_calls"].includes(String(finish))) throw invalidFinish(finish);
  if (message.content !== null && typeof message.content !== "string") throw invalidResponse("CONTENT");
  if (message.reasoning_content !== undefined && message.reasoning_content !== null && typeof message.reasoning_content !== "string") throw invalidResponse("REASONING_CONTENT");
  if (message.tool_calls !== undefined && !Array.isArray(message.tool_calls)) throw invalidResponse("TOOL_CALLS");
  if ((message.content?.length ?? 0) > MAX_MODEL_TEXT || (message.reasoning_content?.length ?? 0) > MAX_MODEL_TEXT || (message.tool_calls?.length ?? 0) > 6) throw invalidResponse("LIMIT");
  const ids = new Set<string>();
  for (const tool of message.tool_calls ?? []) {
    if (!tool || tool.type !== "function" || typeof tool.id !== "string" || !tool.id || tool.id.length > 200 || typeof tool.function?.name !== "string" || !tool.function.name || tool.function.name.length > 200
      || typeof tool.function.arguments !== "string" || tool.function.arguments.length > 6000) throw invalidResponse("TOOL_CALLS");
    if (ids.has(tool.id)) throw invalidResponse("TOOL_CALLS");
    ids.add(tool.id);
  }
  if (!message.content?.trim() && !message.tool_calls?.length) throw invalidResponse("EMPTY");
  return { content: message.content, ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}), ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}), finishReason: String(finish) };
}

/** Only assembled, bounded function calls can leave the provider boundary. */
export class ModelStreamDecoder {
  private frames = new SseDecoder();
  private content = "";
  private reasoning = "";
  private tools = new Map<number, ModelToolCall>();
  private finish: unknown;
  private done = false;
  private progressRevision = 0;
  constructor(private diagnosticContext?: ModelDiagnosticContext, private requestId?: unknown) {}
  get complete() { return this.done; }
  get progress() { return this.progressRevision; }
  push(text: string): string {
    let delta = "";
    let frames: string[];
    try { frames = this.frames.push(text); } catch { throw invalidResponse("SSE"); }
    for (const data of frames) {
      if (this.done) throw invalidResponse("AFTER_DONE");
      if (data === "[DONE]") { this.done = true; continue; }
      let parsed;
      try { parsed = JSON.parse(data); } catch { throw invalidResponse("JSON"); }
      if (parsed?.error != null) throw upstreamModelFailure(parsed, this.diagnosticContext, undefined, this.requestId);
      if (!parsed || !Array.isArray(parsed.choices)) throw invalidResponse("CHOICES");
      if (!parsed.choices.length) continue; // optional usage-only chunk
      const choice = parsed.choices[0];
      if (parsed.choices.length !== 1 || !choice || choice.index !== 0 || this.finish) throw invalidResponse("CHOICES");
      if (!choice.delta || typeof choice.delta !== "object" || Array.isArray(choice.delta)) throw invalidResponse("DELTA");
      const part = choice.delta;
      let progressed = false;
      if (part.reasoning_content != null) {
        if (typeof part.reasoning_content !== "string") throw invalidResponse("REASONING_CONTENT");
        this.reasoning += part.reasoning_content;
        if (this.reasoning.length > MAX_MODEL_TEXT) throw invalidResponse("REASONING_CONTENT");
        progressed ||= part.reasoning_content.length > 0;
      }
      if (part.content != null) {
        if (typeof part.content !== "string") throw invalidResponse("CONTENT");
        this.content += part.content; delta += part.content;
        if (this.content.length > MAX_MODEL_TEXT) throw invalidResponse("LIMIT");
        progressed ||= part.content.length > 0;
      }
      if (part.tool_calls !== undefined) {
        if (!Array.isArray(part.tool_calls) || part.tool_calls.length > 6) throw invalidResponse("TOOL_CALLS");
        for (const item of part.tool_calls) {
          if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index > 5 || item.type && item.type !== "function") throw invalidResponse("TOOL_CALLS");
          const tool = this.tools.get(item.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
          for (const value of [item.id, item.function?.name, item.function?.arguments]) if (value !== undefined && typeof value !== "string") throw invalidResponse("TOOL_CALLS");
          tool.id += item.id ?? "";
          tool.function.name += item.function?.name ?? "";
          tool.function.arguments += item.function?.arguments ?? "";
          if (tool.id.length > 200 || tool.function.name.length > 200 || tool.function.arguments.length > 6000) throw invalidResponse("TOOL_CALLS");
          this.tools.set(item.index, tool);
          progressed ||= Boolean(item.id || item.function?.name || item.function?.arguments);
        }
      }
      if (choice.finish_reason != null) {
        if (!["stop", "tool_calls"].includes(choice.finish_reason)) throw invalidFinish(choice.finish_reason);
        this.finish = choice.finish_reason;
      }
      if (progressed) this.progressRevision++;
    }
    return delta;
  }
  result() {
    if (!this.done) throw diagnosedModelFailure("AI_STREAM_INCOMPLETE", "模型响应流提前结束，回答不完整，请重试。", { category: "incomplete_stream", reason: "响应流结束前未收到[DONE]标记。" });
    const tool_calls = [...this.tools.entries()].sort(([a], [b]) => a - b).map(([, value]) => value);
    return validateMessage({ content: this.content || null, ...(this.reasoning ? { reasoning_content: this.reasoning } : {}), ...(tool_calls.length ? { tool_calls } : {}) }, this.finish);
  }
}

export function modelMessages(messages: ModelMessage[]) {
  return messages.map(({ image, ...message }) => image && message.role === "user"
    ? { ...message, content: [{ type: "text", text: message.content }, { type: "image_url", image_url: { url: image } }] }
    : message);
}

export const callModel: ModelTransport = async (input) => {
  const endpoint = await resolvePublicEndpoint(input.baseUrl, input.signal);
  // Collect the same provider stream even for callers that need only the final JSON reply.
  const body = JSON.stringify({ model: input.model, messages: modelMessages(input.messages), tools: input.tools.length ? input.tools : undefined, stream: true,
    max_tokens: input.maxTokens ?? 2048, ...(input.toolChoice ? { tool_choice: { type: "function", function: { name: input.toolChoice } } } : {}) });
  try {
    return await new Promise<Awaited<ReturnType<ModelTransport>>>((resolve, reject) => {
      let settled = false, hasProgress = false, progressTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown, result?: Awaited<ReturnType<ModelTransport>>) => {
        if (settled) return;
        settled = true; clearTimeout(progressTimer); input.signal?.removeEventListener("abort", abort);
        if (error) { req.destroy(); reject(error); } else resolve(result!);
      };
      const resetProgressDeadline = () => {
        clearTimeout(progressTimer);
        progressTimer = setTimeout(() => finish(hasProgress
          ? new AssistantFailure("AI_MODEL_IDLE_TIMEOUT", "模型已连续60秒没有新的响应，已停止本次回答。请稍后重试。")
          : new AssistantFailure("AI_MODEL_FIRST_RESPONSE_TIMEOUT", "模型在60秒内没有开始响应，已停止本次请求。请稍后重试或联系管理员检查连接。")), 60_000);
      };
      const req = request(endpoint.url, {
        method: "POST", family: endpoint.address.family,
        lookup: (_hostname, _options, callback) => callback(null, endpoint.address.address, endpoint.address.family),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${input.apiKey}`, "Content-Length": Buffer.byteLength(body) }
      }, async (response) => {
        const requestId = response.headers["x-request-id"] ?? response.headers["request-id"] ?? response.headers["x-correlation-id"];
        if (response.statusCode !== 200) {
          // Read only a bounded error envelope. A stalled/error page must not
          // consume the model timeout, and no raw body is put on the Error.
          const chunks: Buffer[] = []; let bytes = 0, oversized = false;
          const bodyTimer = setTimeout(() => response.destroy(), 2000);
          try {
            for await (const chunk of response) {
              bytes += chunk.length;
              if (bytes > 16_384) { oversized = true; break; }
              chunks.push(Buffer.from(chunk));
            }
          } catch { /* The HTTP status remains authoritative when the body is cut short. */ }
          finally { clearTimeout(bodyTimer); response.destroy(); }
          let envelope: unknown;
          if (!oversized) { try { envelope = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* Non-JSON bodies are never retained. */ } }
          finish(upstreamModelFailure(envelope, input, response.statusCode ?? 0, requestId)); return;
        }
        if (!response.headers["content-type"]?.includes("text/event-stream")) { finish(invalidResponse("CONTENT_TYPE")); response.destroy(); return; }
        let size = 0;
        const decoder = new TextDecoder("utf-8", { fatal: true }), stream = new ModelStreamDecoder(input, requestId);
        const utf8 = (chunk?: Uint8Array, streaming = false) => {
          try { return decoder.decode(chunk, { stream: streaming }); } catch { throw invalidResponse("UTF8"); }
        };
        const decode = async (text: string) => {
          const previousProgress = stream.progress, delta = stream.push(text);
          // Headers, comments, empty deltas and usage-only frames do not prove model progress.
          if (stream.progress !== previousProgress) {
            hasProgress = true; resetProgressDeadline();
            try { await input.onProgress?.(); }
            catch (error) { throw error instanceof DomainError ? error : new AssistantFailure("AI_PROGRESS_FAILED", "助手进度校验未完成，请稍后重试。"); }
          }
          if (settled) return;
          if (delta) {
            try { await input.onDelta?.(delta); }
            catch (error) { throw error instanceof DomainError ? error : new AssistantFailure("AI_DELIVERY_FAILED", "回答未能继续显示，请稍后重试。"); }
          }
        };
        try {
          for await (const chunk of response) {
            if (settled) return;
            size += chunk.length;
            if (size > 1_000_000) throw new AssistantFailure("AI_RESPONSE_TOO_LARGE", "模型响应过大，请缩小问题范围后重试。");
            await decode(utf8(chunk, true));
            if (settled) return;
            // The protocol terminator is authoritative; a proxy may keep its socket open.
            if (stream.complete) { finish(undefined, stream.result()); response.destroy(); return; }
          }
          await decode(utf8());
          finish(undefined, stream.result());
        } catch (error) { finish(error); }
      });
      const abort = () => finish(input.signal!.reason);
      input.signal?.addEventListener("abort", abort, { once: true });
      req.once("error", error => finish(error));
      resetProgressDeadline();
      if (input.signal?.aborted) abort(); else req.end(body);
    });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    const diagnostic = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code ?? "") ? "AI_TLS_FAILED"
      : ["ECONNRESET", "ECONNREFUSED", "ENETUNREACH", "ETIMEDOUT"].includes(code ?? "") ? `AI_${code}` : "AI_MODEL_CONNECTION_FAILED";
    throw new AssistantFailure(diagnostic, "模型服务连接失败，请稍后重试或联系管理员检查连接。");
  }
};
