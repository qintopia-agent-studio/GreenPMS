import { extensionEligible, extensionEnd } from "../../../packages/contracts/src/copilot.ts";
import { validateAssistantImage, visionChallenge } from "./assistant-image.ts";
import { membershipProductsForProperty, membershipVersion } from "../../../packages/db/src/membership-catalog.ts";
import { randomUUID } from "node:crypto";
import { setTimeout as retryDelay } from "node:timers/promises";
import { buildAssistantSystemPrompt, pagePlannerPrompt } from "./assistant-prompt.ts";
import { paymentAllocationEnabled } from "../../../packages/db/src/payment-allocation.ts";
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { sql, type Kysely } from "kysely";
import { DomainError, type AuthPrincipal } from "@qintopia/contracts";
import type { Database } from "@qintopia/db";
import { listOrders, listMemberPage, listAvailability, getOrderView, propertyLocalToday } from "@qintopia/db";
import { assistantGuides, assistantOrderActions, type AssistantChatReply, type AssistantChatRequest, type AssistantEntry, type AssistantSettings, type AssistantSettingsInput } from "../../../packages/contracts/src/assistant.ts";
import { authenticateRequest, requirePropertyAccess } from "./auth.ts";
import { ErrorResponse, Id } from "./schemas.ts";
import { aiError, callModel, decryptKey, encryptKey, keyReady, normalizeBaseUrl, resolvePublicEndpoint, type ModelMessage, type ModelTool, type ModelTransport } from "./assistant-model.ts";
import { beginAssistantQuestion, createAssistantQuestionProgress, finishAssistantQuestion, maintainAssistantQuestions } from "./assistant-question-records.ts";
import { abortable, AssistantFailure, assistantLifetime } from "./assistant-lifetime.ts";
import { AssistantProviderRouter, assertConnectionTest, connectionTestInput, createProviderTestReceipts, providerAvailable, providerCredentials, providerFault, providerRetryable, providerSettings, recoveryCancelled, selectProviderSnapshot, type ProviderSettingsRow } from "./assistant-providers.ts";
import { modelFailureDiagnostic } from "./assistant-model-diagnostics.ts";
import type { AssistantProviderRole } from "../../../packages/contracts/src/assistant.ts";

function guestName(value: unknown): string {
  if (!value || typeof value !== "object") return "未记录";
  const guest = value as Record<string, unknown>;
  return typeof guest.nickname === "string" && guest.nickname ? guest.nickname : typeof guest.fullName === "string" ? guest.fullName : "未记录";
}
const text = (maxLength = 120) => Type.String({ maxLength });
const querySchema = Type.Object({ propertyId: Id }, { additionalProperties: false });
const settingsSchema = Type.Object({ propertyId: Id, expectedVersion: Type.Integer({ minimum: 0 }), enabled: Type.Boolean(), baseUrl: Type.String({ minLength: 1, maxLength: 2048 }), model: Type.String({ minLength: 1, maxLength: 120, pattern: "\\S" }), apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, pattern: "^[^\\s]+$" })), provider: Type.Optional(Type.Union([Type.Literal("primary"), Type.Literal("backup")])), name: Type.Optional(Type.String({ minLength: 1, maxLength: 80, pattern: "\\S" })), providerEnabled: Type.Optional(Type.Boolean()), testToken: Type.Optional(Type.String({ maxLength: 100 })) }, { additionalProperties: false });
const testSchema = Type.Object({ ...settingsSchema.properties, vision: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
const chatSchema = Type.Object({ screen: Type.Optional(Type.String({ minLength: 2, maxLength: 28000 })), image: Type.Optional(Type.String({ minLength: 1, maxLength: 11_185_000 })), propertyId: Id, message: Type.String({ minLength: 1, maxLength: 4000, pattern: "\\S" }), conversationId: Type.Optional(Id), page: text(200), orderId: Type.Optional(Id), source: Type.Optional(Type.Union([Type.Literal("USER"), Type.Literal("SUGGESTION"), Type.Literal("UNKNOWN")])), useBackup: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
const failures = { 400: ErrorResponse, 401: ErrorResponse, 403: ErrorResponse, 404: ErrorResponse, 409: ErrorResponse, 429: ErrorResponse, 500: ErrorResponse };
const providerResponse = Type.Object({ name: Type.String(), enabled: Type.Boolean(), baseUrl: Type.String(), model: Type.String(), hasKey: Type.Boolean(), testedAt: Type.Union([Type.String(), Type.Null()]) });
const routingResponse = Type.Object({ state: Type.Union(["primary", "backup", "checking", "unavailable"].map(value => Type.Literal(value))), retryAfter: Type.Union([Type.String(), Type.Null()]), lastFailure: Type.Union([Type.String(), Type.Null()]), lastCheckedAt: Type.Union([Type.String(), Type.Null()]) });
const settingsResponse = Type.Object({ version: Type.Integer(), enabled: Type.Boolean(), baseUrl: Type.String(), model: Type.String(), hasKey: Type.Boolean(), keyReady: Type.Boolean(), canManage: Type.Boolean(), managementPropertyId: Type.Union([Id, Type.Null()]), updatedAt: Type.Union([Type.String(), Type.Null()]), backupAvailable: Type.Boolean(), providers: Type.Optional(Type.Object({ primary: providerResponse, backup: providerResponse })), routing: Type.Optional(routingResponse) });
const settingsActionSchema = Type.Object({ propertyId: Id, expectedVersion: Type.Integer({ minimum: 0 }) }, { additionalProperties: false });
const extensionSchema = Type.Object({ propertyId: Id, orderId: Id, revisionId: Id, unitId: Id,
  room: text(200), from: text(10), to: text(10), reason: text(300) });
const entrySchema = Type.Object({ extension: Type.Optional(extensionSchema), page: Type.Union(["inventory", "orders", "members", "today", "settings", "order"].map(v => Type.Literal(v))), label: Type.String(), steps: Type.Array(Type.String()), orderId: Type.Optional(Id), memberId: Type.Optional(Id), action: Type.Optional(Type.Union(assistantOrderActions.map(v => Type.Literal(v)))) }, { additionalProperties: false });
const toolSchemas = {
  search_orders: Type.Object({ query: text(), status: Type.Optional(Type.Union(["RESERVED", "CHECKED_IN", "CHECKED_OUT", "CANCELLED", "NO_SHOW"].map(v => Type.Literal(v)))) }, { additionalProperties: false }),
  search_members: Type.Object({ query: Type.String({ minLength: 1, maxLength: 120 }) }, { additionalProperties: false }),
  availability: Type.Object({ arrivalDate: Type.String({ format: "date" }), departureDate: Type.String({ format: "date" }) }, { additionalProperties: false }),
  order_details: Type.Object({ orderId: Id }, { additionalProperties: false }),
  open_entry: Type.Object({ nights: Type.Optional(Type.Integer({ minimum: 1, maximum: 366 })), departure: Type.Optional(text(10)),
    reason: Type.Optional(text(300)), page: Type.Union(["inventory", "orders", "members", "today", "settings", "order"].map(v => Type.Literal(v))), orderId: Type.Optional(Id), memberId: Type.Optional(Id), action: Type.Optional(Type.Union(assistantOrderActions.map(v => Type.Literal(v)))) }, { additionalProperties: false })
};
const descriptions: Record<keyof typeof toolSchemas, string> = {
  search_orders: "查询当前门店订单，最多20条；query可按客人或房号搜索，空字符串查询最近订单。结果可能有下一页，不能据此声称全店总数。",
  search_members: "按姓名、昵称或手机号搜索当前门店会员，最多20条，隐藏证件和完整手机号。",
  availability: "查询指定入住到离店日期（不含离店日）的可用房间和床位；最多31晚，只读、不预订。",
  order_details: "读取当前门店订单摘要及当前可用操作；涉及此单金额和可操作性必须先读。",
  open_entry: "仅当要求直接打开入口或需要定位具体订单、会员时提供页面入口。其它任务说明可点帮我操作，尚未打开或执行。订单操作必须有真实orderId；没有唯一目标时先查询并澄清。一次只打开一个最相关入口。文字或图片明确要续住时用page=order、action=EXTEND_STAY和nights（增加晚数）或departure（新退房日YYYY-MM-DD），reason只填原话中的原因。提供建议，等待点帮我操作。只问规则不调用，只要求打开入口不传续住参数。"
};
export const assistantTools: ModelTool[] = Object.entries(toolSchemas).map(([name, parameters]) => ({ type: "function", function: { name, description: descriptions[name as keyof typeof descriptions], parameters } }));
// Value.Check does not install format validators here; date bounds are independently checked below.
function toolArgs(name: string, input: string): Record<string, string> {
  if (!(name in toolSchemas) || !Object.hasOwn(toolSchemas, name)) throw aiError("助手请求了不支持的工具。");
  let args: unknown;
  try { args = JSON.parse(input); } catch { throw aiError("助手工具参数不完整，请重新描述需求。"); }
  const schema = toolSchemas[name as keyof typeof toolSchemas];
  const validationSchema = name === "availability" ? Type.Object({ arrivalDate: text(10), departureDate: text(10) }, { additionalProperties: false }) : schema;
  if (!Value.Check(validationSchema, args)) throw aiError("助手工具参数不合法，本次未执行。");
  return Object.fromEntries(Object.entries(args as object).map(([key, value]) => [key, String(value)]));
}
export function validateDateRange(arrival: string, departure: string) {
  const valid = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
  if (!valid(arrival) || !valid(departure) || departure <= arrival || (Date.parse(departure) - Date.parse(arrival)) / 86400000 > 31)
    throw aiError("请提供有效的入住和离店日期，一次最多查询31晚。");
}
async function currentUser(db: Kysely<Database>, request: FastifyRequest, propertyId: string) {
  const principal = await authenticateRequest(db, request);
  if (principal.credentialType !== "SESSION") throw new DomainError("INSUFFICIENT_ACCESS", "AI 助手仅支持网页登录。", 403);
  requirePropertyAccess(principal, propertyId, "READ"); return principal;
}
async function isAdmin(db: Kysely<Database>, principal: AuthPrincipal, propertyId: string) {
  if (principal.propertyAccess.get(propertyId) !== "WRITE") return false;
  return Boolean(await db.selectFrom("staff_profile_assignments").select("subject_id").where("subject_id", "=", principal.subjectId).where("property_id", "=", propertyId).where("profile", "=", "ADMIN").executeTakeFirst());
}
const readSettings = (db: Kysely<Database>) => db.selectFrom("ai_model_settings").selectAll().where("scope_id", "=", "installation").executeTakeFirst();
async function adminSettings(db: Kysely<Database>, request: FastifyRequest, propertyId: string) {
  const principal = await currentUser(db, request, propertyId), row = await readSettings(db);
  if (!await isAdmin(db, principal, propertyId) || row && row.management_property_id !== propertyId)
    throw new DomainError("INSUFFICIENT_ACCESS", "仅模型配置所属门店的管理员可维护连接。", 403);
  return { principal, row };
}
async function settingsView(db: Kysely<Database>, request: FastifyRequest, propertyId: string, router: AssistantProviderRouter): Promise<AssistantSettings> {
  const principal = await currentUser(db, request, propertyId), row = await readSettings(db);
  const canManage = await isAdmin(db, principal, propertyId) && (!row || row.management_property_id === propertyId);
  const routing = router.status(row);
  return { version: canManage ? row?.version ?? 0 : 0, enabled: row?.enabled ?? false, baseUrl: canManage ? row?.base_url ?? "" : "", model: canManage ? row?.model ?? "" : "",
    hasKey: canManage && Boolean(row?.encrypted_key), keyReady: canManage && keyReady(), canManage, managementPropertyId: canManage ? row?.management_property_id ?? null : null, updatedAt: canManage ? row?.updated_at.toISOString() ?? null : null,
    backupAvailable: Boolean(row?.enabled && providerAvailable(row, "backup")),
    ...(canManage ? { providers: { primary: providerSettings(row, "primary"), backup: providerSettings(row, "backup") }, routing } : {}) };
}
async function configuredInput(db: Kysely<Database>, request: FastifyRequest, body: AssistantSettingsInput, needsKey = false) {
  const { principal, row } = await adminSettings(db, request, body.propertyId);
  if ((row?.version ?? 0) !== body.expectedVersion) throw new DomainError("AGGREGATE_VERSION_CONFLICT", "配置已被其他管理员更新，请重新载入后核对。", 409);
  const role = body.provider ?? "primary", provider = providerSettings(row, role);
  const baseUrl = normalizeBaseUrl(body.baseUrl), model = body.model.trim(), name = body.name?.trim() ?? provider.name;
  if (!model || !name) throw aiError("请填写供应商名称和模型名称。");
  if ((!provider.hasKey || provider.baseUrl !== baseUrl) && !body.apiKey) throw aiError("首次配置或更换服务地址时，请填写对应的新 API Key。");
  const encryptedKey = role === "primary" ? row?.encrypted_key : row?.backup_encrypted_key;
  const apiKey = body.apiKey ?? (needsKey && encryptedKey ? decryptKey(encryptedKey) : "");
  const proofKey = { kind: body.apiKey ? "input" : "stored", value: body.apiKey ?? encryptedKey ?? "" };
  return { principal, row, role, name, providerEnabled: body.providerEnabled ?? provider.enabled, baseUrl, model, apiKey, proofKey };
}
function settingsError(error: unknown): never {
  const message = (error as Error).message;
  if (message === "AI_FORBIDDEN") throw new DomainError("INSUFFICIENT_ACCESS", "当前会话无权修改配置。", 403);
  if (message === "AI_STALE") throw new DomainError("AGGREGATE_VERSION_CONFLICT", "配置已更新，请重新载入核对。", 409);
  if (message === "AI_TEST_REQUIRED") throw aiError("启用或更换供应商前，请先测试当前连接并通过工具调用验证。");
  if (message === "AI_PRIMARY_REQUIRED") throw aiError("请先保存主供应商配置，再设置备用供应商。");
  if (message === "AI_KEY_REQUIRED") throw aiError("更换服务地址时，请填写对应的新 API Key。");
  throw aiError("配置保存未完成，请重新载入核对后重试。");
}
interface Conversation { subjectId: string; credentialId: string; propertyId: string; conversationVersion: number; messages: ModelMessage[]; expiresAt: number; busy: boolean }

export function registerAssistant(app: FastifyInstance, db: Kysely<Database>, transport: ModelTransport = callModel) {
  const conversations = new Map<string, Conversation>();
  const activeSubjects = new Set<string>();
  const activeLifetimes = new Set<ReturnType<typeof assistantLifetime>>();
  const router = new AssistantProviderRouter(), tests = createProviderTestReceipts();
  const invalidate = async () => {
    conversations.clear(); tests.clear();
    for (const lifetime of activeLifetimes) lifetime.cancel();
    router.sync(await readSettings(db));
  };
  const proofContext = (input: Awaited<ReturnType<typeof configuredInput>>, body: AssistantSettingsInput) => ({
    actor: input.principal.subjectId, session: input.principal.credentialId, property: body.propertyId,
    version: body.expectedVersion, role: input.role, baseUrl: input.baseUrl, model: input.model, key: input.proofKey
  });
  const runRecovery = (settings: ProviderSettingsRow, signal: AbortSignal, checkAdmin?: () => Promise<unknown>) => {
    return new Promise<void>((resolve, reject) => {
      const controller = new AbortController();
      const cancelled = () => controller.abort(signal.reason);
      signal.addEventListener("abort", cancelled, { once: true });
      if (signal.aborted) cancelled();
      let checking = false;
      const verify = async () => {
        const current = await abortable(readSettings(db), controller.signal);
        if (!current?.enabled || current.version !== settings.version || !providerAvailable(current, "primary"))
          throw new AssistantFailure("AI_CONFIG_CHANGED", "模型配置已变化。");
        if (checkAdmin) await abortable(checkAdmin(), controller.signal);
        controller.signal.throwIfAborted();
      };
      const watch = setInterval(() => {
        if (checking || controller.signal.aborted) return;
        checking = true;
        void verify().catch(error => controller.abort(error)).finally(() => { checking = false; });
      }, 1000);
      watch.unref();
      const start = async () => {
        await verify();
        const result = await abortable(transport({ ...providerCredentials(settings, "primary"), ...connectionTestInput(),
          signal: controller.signal, onDelta: async () => {}, onProgress: async () => { controller.signal.throwIfAborted(); }
        }), controller.signal);
        assertConnectionTest(result); await verify();
      };
      void start().then(() => { app.log.info({ code: "AI_PRIMARY_RECOVERED", version: settings.version }, "Assistant primary recovery check completed"); resolve(); }, error => {
        app.log.warn({ code: providerFault(error) ? error.diagnostic : recoveryCancelled(error) ? "AI_RECOVERY_CANCELLED" : "AI_RECOVERY_FAILED", version: settings.version, providerDiagnostic: modelFailureDiagnostic(error) }, "Assistant primary recovery check did not complete"); reject(error);
      }).finally(() => { clearInterval(watch); signal.removeEventListener("abort", cancelled); controller.abort(); });
    });
  };
  const guard = (schema: TSchema) => () => (data: unknown) => Value.Check(schema, data) ? { value: data } : { error: new Error("请核对必填字段和格式。") };
  app.get("/api/v1/assistant/settings", { schema: { tags: ["auth"], querystring: querySchema, response: { 200: settingsResponse, ...failures } } }, async request => settingsView(db, request, (request.query as { propertyId: string }).propertyId, router));
  app.put("/api/v1/assistant/settings", { validatorCompiler: guard(settingsSchema), config: { rateLimit: { max: 10, timeWindow: "1 minute" } }, schema: { tags: ["auth"], body: settingsSchema, response: { 200: settingsResponse, ...failures } } }, async request => {
    const body = request.body as AssistantSettingsInput, input = await configuredInput(db, request, body);
    const previous = providerSettings(input.row, input.role);
    const connectionChanged = previous.baseUrl !== input.baseUrl || previous.model !== input.model || Boolean(body.apiKey);
    if ((connectionChanged || body.enabled && input.providerEnabled) && !keyReady()) throw aiError("服务端密钥保护尚未配置，暂不能启用或更换供应商。");
    if (connectionChanged || body.enabled && input.providerEnabled && (!input.row?.enabled || !previous.enabled)) await resolvePublicEndpoint(input.baseUrl);
    const encrypted = body.apiKey ? encryptKey(body.apiKey) : null;
    const tested = tests.matches(proofContext(input, body), body.testToken);
    try {
      await sql`SELECT qintopia_save_ai_provider_settings(${input.principal.subjectId}, ${input.principal.credentialId}, ${body.propertyId}, ${body.expectedVersion}, ${body.enabled}, ${input.role}, ${input.name}, ${input.providerEnabled}, ${input.baseUrl}, ${input.model}, ${encrypted}, ${tested})`.execute(db);
    } catch (error) { settingsError(error); }
    await invalidate(); return settingsView(db, request, body.propertyId, router);
  });
  app.post("/api/v1/assistant/test", { validatorCompiler: guard(testSchema), config: { rateLimit: { max: 5, timeWindow: "1 minute" } }, schema: { tags: ["auth"], body: testSchema, response: { 200: Type.Object({ message: Type.String(), testToken: Type.Optional(Type.String()) }), ...failures } } }, async (request, reply) => {
    const body = request.body as AssistantSettingsInput;
    const input = await configuredInput(db, request, body, true);
    const lifetime = assistantLifetime(request, reply); activeLifetimes.add(lifetime);
    let lastAccessCheck = Date.now();
    const verify = async () => {
      const current = await abortable(adminSettings(db, request, body.propertyId), lifetime.signal);
      if ((current.row?.version ?? 0) !== body.expectedVersion) throw aiError("模型配置已变化，请重新载入后测试。");
      lifetime.check(); lastAccessCheck = Date.now();
    };
    try {
      if ((request.body as { vision?: boolean }).vision) {
        const probe = await visionChallenge();
        await verify();
        const result = await abortable(transport({ ...input, messages: [{ role: "user", content: probe.question, image: probe.image }],
          tools: [], signal: lifetime.signal, onProgress: lifetime.progress }), lifetime.signal);
        await verify();
        if (result.content?.toLowerCase().replace(/[^a-z]/g, "") !== probe.answer)
          throw aiError("未能正确识别测试图，请检查模型的图片能力。文字配置不受影响。");
        return { message: "已正确识别测试图。本次不修改连接配置。" };
      }
      const result = await abortable(transport({ ...input, ...connectionTestInput(), signal: lifetime.signal,
        onDelta: async () => {}, onProgress: async () => { lifetime.progress(); if (Date.now() - lastAccessCheck >= 1000) await verify(); }
      }), lifetime.signal);
      assertConnectionTest(result); await verify();
      return { message: "连接与工具调用测试通过。测试不会保存配置。", testToken: tests.issue(proofContext(input, body)) };
    } catch (error) {
      request.log.warn({ code: error instanceof AssistantFailure ? error.diagnostic : "AI_CONNECTION_TEST_FAILED", provider: input.role, configVersion: body.expectedVersion, providerDiagnostic: modelFailureDiagnostic(error) }, "Assistant connection test did not complete");
      throw error;
    } finally { activeLifetimes.delete(lifetime); lifetime.dispose(); }
  });
  app.post("/api/v1/assistant/promote-backup", { validatorCompiler: guard(settingsActionSchema), config: { rateLimit: { max: 10, timeWindow: "1 minute" } }, schema: { tags: ["auth"], body: settingsActionSchema, response: { 200: settingsResponse, ...failures } } }, async request => {
    const body = request.body as { propertyId: string; expectedVersion: number };
    const { principal } = await adminSettings(db, request, body.propertyId);
    try { await sql`SELECT qintopia_promote_ai_backup(${principal.subjectId}, ${principal.credentialId}, ${body.propertyId}, ${body.expectedVersion})`.execute(db); }
    catch (error) { settingsError(error); }
    tests.clear(); router.sync(await readSettings(db));
    return settingsView(db, request, body.propertyId, router);
  });
  app.post("/api/v1/assistant/recover-primary", { validatorCompiler: guard(settingsActionSchema), config: { rateLimit: { max: 5, timeWindow: "1 minute" } }, schema: { tags: ["auth"], body: settingsActionSchema, response: { 200: Type.Object({ message: Type.String(), settings: settingsResponse }), ...failures } } }, async request => {
    const body = request.body as { propertyId: string; expectedVersion: number };
    const { row } = await adminSettings(db, request, body.propertyId);
    if (!row || row.version !== body.expectedVersion) throw new DomainError("AGGREGATE_VERSION_CONFLICT", "配置已更新，请重新载入核对。", 409);
    if (!row.enabled || !providerAvailable(row, "primary")) throw aiError("主供应商尚未启用，请先配置并启用。");
    const success = await router.probe(row, signal => runRecovery(row, signal, () => adminSettings(db, request, body.propertyId)), true);
    await adminSettings(db, request, body.propertyId);
    return { message: success ? "主供应商检查通过，后续新提问优先使用主供应商。" : "主供应商尚未恢复，将继续按当前路由处理；10分钟后有新提问时再检查。", settings: await settingsView(db, request, body.propertyId, router) };
  });
  app.post("/api/v1/assistant/questions/:questionId/feedback", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
    schema: { tags: ["queries"], params: Type.Object({ questionId: Id }, { additionalProperties: false }),
      body: Type.Object({ propertyId: Id, feedback: Type.Union([Type.Literal("RESOLVED"), Type.Literal("UNRESOLVED")]) }, { additionalProperties: false }),
      response: { 200: Type.Object({ saved: Type.Literal(true) }), ...failures } }
  }, async request => {
    const body = request.body as { propertyId: string; feedback: string };
    const principal = await currentUser(db, request, body.propertyId);
    try {
      await sql`SELECT qintopia_feedback_ai_question(${(request.params as { questionId: string }).questionId}, ${principal.subjectId}, ${principal.credentialId}, ${body.propertyId}, ${body.feedback})`.execute(db);
    } catch (error) {
      if ((error as Error).message === "AI_QUESTION_NOT_FOUND") throw new DomainError("NOT_FOUND", "未找到可反馈的问题，或记录已过保留期。", 404);
      if ((error as Error).message === "AI_QUESTION_FORBIDDEN") throw new DomainError("INSUFFICIENT_ACCESS", "当前会话不能提交此反馈。", 403);
      throw new DomainError("INTERNAL_ERROR", "反馈未能保存，请稍后重试。", 500);
    }
    return { saved: true as const };
  });
  app.post("/api/v1/assistant/chat", { bodyLimit: 12 * 1024 * 1024, validatorCompiler: guard(chatSchema), config: { compress: false, rateLimit: { max: 20, timeWindow: "1 minute" } }, schema: { tags: ["queries"], body: chatSchema, response: { 200: Type.Object({ conversationId: Id, text: Type.String(), entries: Type.Array(entrySchema), questionId: Type.Optional(Id) }), ...failures } } }, async (request, reply) => {
    const body = request.body as AssistantChatRequest, principal = await currentUser(db, request, body.propertyId);
    if (body.screen && (!body.conversationId || body.image)) throw aiError("请先发送本轮需求，再开始界面操作。");
    if (body.image) await validateAssistantImage(body.image);
    const startedAt = Date.now(), id = body.conversationId ?? randomUUID(), toolsUsed = new Set<string>();
    const knownConversation = conversations.get(id);
    const recordConversation = !body.conversationId || knownConversation?.subjectId === principal.subjectId && knownConversation.propertyId === body.propertyId && knownConversation.credentialId === principal.credentialId ? id : randomUUID();
    const lifetime = assistantLifetime(request, reply); activeLifetimes.add(lifetime);
    let questionProgress: ReturnType<typeof createAssistantQuestionProgress> | undefined;
    const progress = () => { lifetime.progress(); questionProgress?.touch(); };
    const wait = async <T>(work: Promise<T>) => {
      const result = await abortable(work, lifetime.signal);
      progress();
      return result;
    };
    const questionRecord = body.screen ? Promise.resolve(undefined) : beginAssistantQuestion(db, app.log, principal, body, recordConversation);
    let questionId: string | undefined;
    let recordedOutcome: "ANSWERED" | "FAILED" = "FAILED", recordedError: string | null = null;
    try {
    questionId = await wait(questionRecord);
    questionProgress = createAssistantQuestionProgress(db, app.log, questionId, principal);
    const initialSettings = await wait(readSettings(db));
    if (!initialSettings?.enabled) { recordedError = "ASSISTANT_DISABLED"; throw aiError("AI 助手尚未启用，请管理员在“设置 → AI 助手”配置连接。"); }
    const selected = await wait(selectProviderSnapshot(router, initialSettings, () => wait(readSettings(db)), body.useBackup));
    // Keep both connections as the question's immutable snapshot, including
    // later tool rounds or one eligible fallback, while priorities may change.
    const settings = selected.settings;
    let selectedProvider: AssistantProviderRole = selected.provider;
    let retriedProvider = false;
    const now = Date.now();
    for (const [id, conversation] of conversations) if (conversation.expiresAt < now && !conversation.busy) conversations.delete(id);
    let conversation = conversations.get(id);
    if (body.conversationId && (!conversation || conversation.subjectId !== principal.subjectId || conversation.credentialId !== principal.credentialId || conversation.propertyId !== body.propertyId || conversation.conversationVersion !== settings.conversation_version)) throw aiError("对话已过期或工作区已变化，请新建对话。");
    if (activeSubjects.has(principal.subjectId) || conversation?.busy) throw new DomainError("RATE_LIMITED", "上一条消息仍在处理，请稍候。", 429);
    if (!conversation) {
      if (conversations.size >= 200) throw new DomainError("RATE_LIMITED", "助手当前繁忙，请稍后重试。", 429);
      conversation = { subjectId: principal.subjectId, credentialId: principal.credentialId, propertyId: body.propertyId, conversationVersion: settings.conversation_version, messages: [], expiresAt: now + 900_000, busy: false };
      conversations.set(id, conversation);
    }
    const entries: AssistantEntry[] = [];
    let lastAccessCheck = 0;
    const freshPrincipal = async () => {
      lifetime.check();
      const fresh = await wait(currentUser(db, request, body.propertyId));
      if (fresh.subjectId !== principal.subjectId || fresh.credentialId !== principal.credentialId) throw new DomainError("INSUFFICIENT_ACCESS", "登录身份已变化。", 403);
      const current = await wait(readSettings(db));
      if (!current?.enabled || current.conversation_version !== settings.conversation_version) throw aiError("模型配置已变化，请新建对话后重试。");
      lifetime.check(); lastAccessCheck = Date.now(); return fresh;
    };
    const orderView = async (orderId: string) => {
      const fresh = await freshPrincipal();
      const order = await db.selectFrom("orders").select("id").where("id", "=", orderId).where("property_id", "=", body.propertyId).executeTakeFirst();
      if (!order) throw new DomainError("NOT_FOUND", "当前门店未找到该订单。", 404);
      return getOrderView(db, orderId, fresh.propertyAccess.get(body.propertyId)!, fresh.propertyCommandGrants.get(body.propertyId) ?? new Set());
    };
    const runTool = async (name: string, args: Record<string, string>) => {
      await freshPrincipal();
      if (name === "search_orders") {
        const result = await listOrders(db, { propertyId: body.propertyId, query: args.query!, pageSize: 20, ...(args.status ? { status: args.status } : {}) });
        return { businessDate: result.businessDate, hasMore: Boolean(result.nextCursor), orders: result.orders.map(o => ({ id: o.id, status: o.status, guest: guestName(o.current_primary_guest), room: o.current_unit_code, arrivalDate: o.arrival_date, departureDate: o.departure_date, amountMinor: o.current_contract_amount_minor, currency: o.currency })) };
      }
      if (name === "search_members") {
        const result = await listMemberPage(db, body.propertyId, args.query, { pageSize: 20 });
        return { hasMore: Boolean(result.nextCursor), members: result.members.map(({ member: m }) => ({ id: m.id, name: m.full_name, nickname: m.nickname, phoneSuffix: m.phone.slice(-4) })) };
      }
      if (name === "availability") {
        validateDateRange(args.arrivalDate!, args.departureDate!);
        const units = await listAvailability(db, body.propertyId, args.arrivalDate!, args.departureDate!);
        return { arrivalDate: args.arrivalDate, departureDate: args.departureDate, totalUnits: units.length, hasMore: units.length > 100, units: units.slice(0, 100).map(u => ({ id: u.id, code: u.code, kind: u.kind, roomType: u.roomTypeCode, available: u.available })) };
      }
      if (name === "order_details") {
        const view = await orderView(args.orderId!);
        return { id: view.order.id, status: view.order.status, arrivalDate: view.order.arrival_date, departureDate: view.order.departure_date, amounts: view.amounts, actions: view.allowedActions.map(a => ({ code: a.code, enabled: a.enabled, reason: a.disabledReason })) };
      }
      if (name === "open_entry") {
        const page = args.page as AssistantEntry["page"];
        const propose = args.nights !== undefined || args.departure !== undefined || args.reason !== undefined;
        if (propose && args.action !== "EXTEND_STAY") throw aiError("增加晚数和新退房日期只用于续住建议。");
        if (body.image && !propose) return { opened: false, message: "图片仅供参考，先向员工说明，不自动打开入口。" };
        if (args.action && page !== "order" || args.orderId && page !== "order" || args.memberId && page !== "members") throw aiError("操作入口参数不匹配。");
        let entry: AssistantEntry;
        if (page === "order") {
          if (!args.orderId) throw aiError("请先确定具体订单，再打开操作入口。");
          const view = await orderView(args.orderId);
          if (args.action) {
            const action = args.action as keyof typeof assistantGuides;
            if (!view.allowedActions.some(a => a.code === action && a.enabled)) throw aiError("当前订单状态或权限不允许此操作，请查看订单详情中的原因。");
            entry = { page, orderId: args.orderId, action, ...assistantGuides[action] };
            if (propose) {
              const unitId = view.currentSegment.inventoryUnitId;
              const unit = view.referencedInventoryUnits.find(u => u.id === unitId);
              const room = unit?.display_code ?? unit?.code;
              if (!room || (body.orderId && body.orderId !== args.orderId))
                throw aiError("请先打开目标订单，再从详情页发起续住。");
              if (!body.orderId) {
                const candidates = await listOrders(db, { propertyId: body.propertyId, query: room, status: "CHECKED_IN", pageSize: 20 });
                if (candidates.nextCursor || candidates.orders.length !== 1 || candidates.orders[0]?.id !== args.orderId || unit?.kind === "BED")
                  return { suggested: false, message: "房号无法唯一确定住客，请员工选定并打开在住订单后再试。" };
              }
              const from = view.effectiveArrangement.departureDate;
              const to = extensionEnd(from, args.nights === undefined ? undefined : Number(args.nights), args.departure);
              if (!to) return { suggested: false, message: "请核对新退房日期与增加的晚数。" };
              const plan = { propertyId: body.propertyId, orderId: args.orderId, unitId, revisionId: view.order.current_revision_id ?? "",
                room, from, to, reason: args.reason?.trim() ?? "" };
              if (!extensionEligible(view, plan)) {
                if (!to || to <= from || view.order.status !== "CHECKED_IN" || view.effectiveArrangement.businessDate > from)
                  return { suggested: false, message: "请核对在住状态和有效退房日期。" };
                // Special pricing and membership must use the full adjustment
                // form. The page planner can guide it without assuming a price.
                entries.push(entry);
                return { suggested: true, room, from, to, message: "请点帮我操作，按原页面核对渠道价格、会员权益和特殊条件。尚未试算或提交。" };
              }
              entry.extension = plan;
              entries.push(entry);
              return { suggested: true, room, from, to, reason: plan.reason, message: "已准备建议，待员工点帮我操作。尚未打开、试算或提交。" };
            }
          } else entry = { page, orderId: args.orderId, label: "订单详情", steps: ["核对客人、住宿安排和订单金额。", "在订单操作区选择需要办理的业务；不可用操作以页面说明为准。"] };
        } else {
          if (page === "settings") await adminSettings(db, request, body.propertyId);
          if (args.memberId) {
            const match = await listMemberPage(db, body.propertyId, undefined, { memberId: args.memberId, pageSize: 1 });
            if (!match.members.length) throw new DomainError("NOT_FOUND", "当前门店未找到该会员。", 404);
          }
          const labels = { inventory: "房态", orders: "订单", members: "会员", today: "工作台", settings: "AI 助手设置" };
          const steps = { inventory: ["先选择日期范围，按房型或房号筛选。", "点击住宿记录查看订单；选择空闲房间或床位和日期开始安排住宿。"], orders: ["使用搜索和状态筛选找到订单。", "打开订单后，核对资料并选择需要办理的操作。"], members: ["按姓名、昵称或手机号搜索会员，打开档案。", "在档案中核对会员合同、权益和相关订单，再选择所需操作。"], today: ["查看今天需要处理的住宿事项。", "进入对应订单，按系统提示办理。"], settings: ["分别填写主用、备用供应商的地址、密钥和模型，测试连接通过后保存并启用。", "点击备用卡片的“设为主用”可互换优先级，保留双方启用状态和对话；当前回答继续，下一条消息按新优先级处理。保存配置仍需新建对话。主故障后可立即检查恢复。"] };
          entry = { page, label: labels[page], steps: steps[page], ...(args.memberId ? { memberId: args.memberId } : {}) };
        }
        entries.push(entry); return { openedEntry: entry, businessSubmitted: false };
      }
      throw aiError("助手请求了不支持的工具。");
    };
    conversation.busy = true; activeSubjects.add(principal.subjectId);
    try {
      lifetime.start();
      if (router.needsProbe(settings)) void router.probe(settings, signal => runRecovery(settings, signal));
      const today = await wait(propertyLocalToday(db, body.propertyId));
      const membershipProducts = body.screen ? [] : await wait(membershipProductsForProperty(db, body.propertyId));
      const messages: ModelMessage[] = body.screen ? [
        { role: "system", content: pagePlannerPrompt(today, principal.propertyAccess.get(body.propertyId) === "WRITE") },
        { role: "user", content: JSON.stringify({ conversation: conversation.messages.slice(-8), screen: body.screen }) }
      ] : [{ role: "system", content: buildAssistantSystemPrompt({
        membershipProducts: membershipProducts.map(membershipVersion), today, page: body.page, ...(body.orderId ? { orderId: body.orderId } : {}), paymentAllocationEnabled: paymentAllocationEnabled()
      }) }, ...conversation.messages, { role: "user", content: body.message, ...(body.image ? { image: body.image } : {}) }];
      // Only successful earlier conversation turns survive a provider hand-off.
      // Failed drafts, reasoning, tool messages and pending entries are local to this question.
      const originalMessages = messages.slice();
      let calls = 0;
      for (let round = 0; round < 4; round++) {
        await freshPrincipal();
        await lifetime.emit({ type: "status", phase: selectedProvider === "backup" ? "fallback" : "thinking", round: round + 1 });
        const modelStarted = Date.now();
        let firstDeltaMs: number | undefined;
        let response;
        const attempt = new AbortController();
        const cancelAttempt = () => attempt.abort(lifetime.signal.reason);
        lifetime.signal.addEventListener("abort", cancelAttempt, { once: true });
        if (lifetime.signal.aborted) cancelAttempt();
        try {
          response = await wait(transport({ ...providerCredentials(settings, selectedProvider), messages, tools: body.screen ? [] : assistantTools, signal: attempt.signal,
            onProgress: async () => {
              attempt.signal.throwIfAborted(); progress();
              // Reasoning/tool-only streams and legacy JSON callers also need live authorization.
              if (Date.now() - lastAccessCheck >= 1000) await freshPrincipal();
              attempt.signal.throwIfAborted();
            },
            ...(lifetime.streaming ? { onDelta: async (text: string) => {
              attempt.signal.throwIfAborted(); firstDeltaMs ??= Date.now() - modelStarted;
              await freshPrincipal(); attempt.signal.throwIfAborted();
              await lifetime.emit({ type: "delta", text, round: round + 1 });
            } } : {}) }));
          request.log.info({ code: "AI_MODEL_COMPLETED", provider: selectedProvider, configVersion: settings.version, round: round + 1, durationMs: Date.now() - modelStarted, firstDeltaMs, finishReason: response.finishReason }, "Assistant model request completed");
        } catch (error) {
          // Stop every producer/callback before deciding whether a second provider may run.
          attempt.abort(error); lifetime.check();
          request.log.warn({ code: error instanceof AssistantFailure ? error.diagnostic : "AI_MODEL_FAILED", provider: selectedProvider, configVersion: settings.version, round: round + 1, durationMs: Date.now() - modelStarted, firstDeltaMs, providerDiagnostic: modelFailureDiagnostic(error) }, "Assistant model request failed");
          if (body.image && modelFailureDiagnostic(error)?.category === "invalid_request")
            throw aiError("模型未接受这张图片，请改用文字或请管理员测试识图能力。");
          if (providerFault(error)) {
            await freshPrincipal();
            if (!retriedProvider && providerRetryable(error) && round < 3) {
              retriedProvider = true;
              request.log.info({ code: "AI_PROVIDER_RETRY", provider: selectedProvider, reason: error.diagnostic, configVersion: settings.version }, "Assistant retrying a transient model failure");
              // Retry only this model request; completed read-only tools are not repeated.
              // Cancellation aborts both this short delay and the entire question.
              await abortable(retryDelay(250, undefined, { signal: lifetime.signal }), lifetime.signal);
              continue;
            }
            if (selectedProvider === "primary") {
              router.failure(settings.version, error);
              const backup = providerAvailable(settings, "backup");
              if (backup && round < 3) {
                selectedProvider = "backup"; retriedProvider = true;
                messages.splice(0, messages.length, ...originalMessages);
                entries.length = 0;
                // No business writes exist in the tool whitelist. Start this question
                // afresh on backup without resetting model/tool budgets or opening stale entries.
                progress();
                request.log.info({ code: "AI_PROVIDER_FALLBACK", reason: error.diagnostic, configVersion: settings.version }, "Assistant switched to backup provider");
                continue;
              }
              if (backup) throw new AssistantFailure(error.diagnostic, error.message, { backupRetryAvailable: true });
            }
          }
          throw error;
        } finally {
          lifetime.signal.removeEventListener("abort", cancelAttempt);
          attempt.abort(new AssistantFailure("AI_ATTEMPT_FINISHED", "模型请求已结束。"));
        }
        if (!response.tool_calls?.length) {
          await freshPrincipal();
          const answer = response.content?.trim(); if (!answer) throw aiError("模型未返回回答，请重试。");
          const result: AssistantChatReply = { conversationId: id, text: answer, entries: entries.slice(-1), ...(questionId ? { questionId } : {}) };
          await lifetime.emit({ type: "done", result });
          if (!body.screen) conversation.messages = [...conversation.messages, { role: "user", content: body.message }, { role: "assistant", content: answer }].slice(-12) as ModelMessage[];
          conversation.expiresAt = Date.now() + 900_000;
          recordedOutcome = "ANSWERED";
          return lifetime.streaming ? reply : result;
        }
        if (body.screen) throw aiError("界面操作不能调用工具，请重新开始。");
        messages.push({ role: "assistant", content: response.content, ...(response.reasoning_content ? { reasoning_content: response.reasoning_content } : {}), tool_calls: response.tool_calls });
        for (const tool of response.tool_calls) {
          if (++calls > 6) throw aiError("本轮查询步骤过多，请把需求拆成更具体的问题。");
          const args = toolArgs(tool.function.name, tool.function.arguments);
          toolsUsed.add(tool.function.name);
          await freshPrincipal();
          await lifetime.emit({ type: "status", phase: "tool", round: round + 1 });
          const toolStarted = Date.now();
          const result = await wait(runTool(tool.function.name, args));
          lifetime.check();
          request.log.info({ code: "AI_TOOL_COMPLETED", tool: tool.function.name, round: round + 1, durationMs: Date.now() - toolStarted }, "Assistant tool completed");
          messages.push({ role: "tool", tool_call_id: tool.id, content: JSON.stringify(result) });
        }
      }
      throw aiError("本轮查询未能完成，请把需求拆成更具体的问题。");
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw aiError("助手暂时无法完成查询，请稍后重试。本次没有提交业务操作。");
    } finally { conversation.busy = false; activeSubjects.delete(principal.subjectId); }
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "REQUEST_FAILED";
      recordedError ??= error instanceof AssistantFailure ? error.diagnostic : ["VALIDATION_ERROR", "INSUFFICIENT_ACCESS", "NOT_FOUND", "RATE_LIMITED", "AUTHENTICATION_REQUIRED", "SESSION_EXPIRED", "INVALID_CREDENTIALS"].includes(code) ? code : "REQUEST_FAILED";
      if (lifetime.fail(error)) return reply;
      throw error;
    } finally {
      questionProgress?.dispose();
      activeLifetimes.delete(lifetime); lifetime.dispose();
      request.log.info({ code: "AI_QUESTION_FINISHED", outcome: recordedOutcome, failure: recordedError, durationMs: Date.now() - startedAt }, "Assistant question finished");
      // Telemetry must not hold the response open after cancellation or an inactivity timeout.
      if (questionId) await abortable(finishAssistantQuestion(db, app.log, questionId, principal, recordedOutcome, recordedError, toolsUsed, startedAt), AbortSignal.timeout(2000)).catch(() => {
        request.log.warn({ code: "AI_QUESTION_FINISH_TIMEOUT" }, "Assistant question telemetry delayed");
      });
      else void questionRecord.then(id => finishAssistantQuestion(db, app.log, id, principal, recordedOutcome, recordedError, toolsUsed, startedAt));
    }
  });
  let maintenance: ReturnType<typeof setInterval> | undefined;
  let maintenanceRun: Promise<void> | undefined;
  const maintain = () => {
    if (!maintenanceRun) maintenanceRun = maintainAssistantQuestions(db, app.log).finally(() => { maintenanceRun = undefined; });
    return maintenanceRun;
  };
  app.addHook("onReady", async () => { await maintain(); maintenance = setInterval(() => void maintain(), 60 * 60 * 1000); maintenance.unref(); });
  app.addHook("onClose", async () => { if (maintenance) clearInterval(maintenance); for (const lifetime of activeLifetimes) lifetime.cancel(new AssistantFailure("AI_CANCELLED", "助手服务已关闭。")); await router.close(); tests.clear(); await maintenanceRun; conversations.clear(); });
}
