export const assistantOrderActions = ["EXTEND_STAY", "MOVE_UNIT", "RECORD_COLLECTION", "REPRICE_ORDER", "CANCEL_ORDER"] as const;
export type AssistantOrderAction = typeof assistantOrderActions[number];
export const assistantGuides: Record<AssistantOrderAction, { label: string; steps: string[] }> = {
  EXTEND_STAY: { label: "续住", steps: ["选择新的离店日期，核对房间与住宿范围。", "查看系统计算的可用性、费用和会员权益变化。", "核对变更摘要后，由你确认提交；不办理时点击取消。"] },
  MOVE_UNIT: { label: "换房", steps: ["选择换房日期和目标房间或床位。", "核对库存、住宿安排与价格变化。", "查看系统预览，确认无误后提交。"] },
  RECORD_COLLECTION: { label: "记录收款", steps: ["核对订单、实收和方式。住宿升级差额在“升级会员”匹配；已办卡请管理员核对补办。", "企微选真实流水，启用分配填本单份额，否则整笔匹配；其他方式填金额和凭据/备注，勿重复记款。", "核对后提交；只登记实收，不代付。记错订单到原单点“冲销”，选记录、写原因，核对已收和匹配变化再确认。"] },
  REPRICE_ORDER: { label: "调整金额", steps: ["填写实际约定的订单金额和调整原因。", "核对原金额、新金额与已收款差额。", "确认后提交；调整订单金额不等于办理收退款。"] },
  CANCEL_ORDER: { label: "取消订单", steps: ["核对客人、订单和取消原因。", "阅读系统展示的库存、会员权益及款项处理提示。", "确认取消不会自动退款或释放流水；需要退款或留存时按正式流程另行核对办理。"] }
};
export type AssistantEntry = { extension?: import("./copilot.ts").ExtensionPlan; page: "inventory" | "orders" | "members" | "today" | "settings" | "order"; label: string; steps: string[]; orderId?: string; memberId?: string; action?: AssistantOrderAction };
export type AssistantProviderRole = "primary" | "backup";
export interface AssistantProviderSettings { name: string; enabled: boolean; baseUrl: string; model: string; hasKey: boolean; testedAt: string | null }
export interface AssistantRoutingStatus { state: "primary" | "backup" | "checking" | "unavailable"; retryAfter: string | null; lastFailure: string | null; lastCheckedAt: string | null }
export interface AssistantSettings { version: number; enabled: boolean; baseUrl: string; model: string; hasKey: boolean; keyReady: boolean; canManage: boolean; managementPropertyId: string | null; updatedAt: string | null; providers?: Record<AssistantProviderRole, AssistantProviderSettings>; routing?: AssistantRoutingStatus; backupAvailable?: boolean }
export interface AssistantSettingsInput { propertyId: string; expectedVersion: number; enabled: boolean; baseUrl: string; model: string; apiKey?: string; provider?: AssistantProviderRole; name?: string; providerEnabled?: boolean; testToken?: string }
export interface AssistantSettingsAction { propertyId: string; expectedVersion: number }
export interface AssistantTestReply { message: string; testToken?: string }
export interface AssistantRecoveryReply { message: string; settings: AssistantSettings }
export type AssistantQuestionFeedback = "RESOLVED" | "UNRESOLVED";
export const assistantImageBytes = 8 * 1024 * 1024;
export const assistantImagePixels = 25_000_000;
export interface AssistantChatRequest { screen?: string; image?: string; propertyId: string; message: string; conversationId?: string; page: string; orderId?: string; source?: "USER" | "SUGGESTION" | "UNKNOWN"; useBackup?: boolean }
export interface AssistantChatReply { conversationId: string; text: string; entries: AssistantEntry[]; questionId?: string }
export type AssistantStreamEvent =
  | { type: "status"; phase: "thinking" | "tool" | "fallback"; round: number }
  | { type: "delta"; text: string; round: number }
  | { type: "done"; result: AssistantChatReply }
  | { type: "error"; code: string; message: string; status: number; backupRetryAvailable?: boolean };
