import { isCredentialManagement } from "@qintopia/contracts";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Copy, KeyRound, RefreshCw, ShieldOff, Trash2 } from "lucide-react";
import { Link } from "react-router-dom";
import { SettingsHint as InfoHint } from "../components/SettingsHint";
import "./settings-access.css";
import { api } from "../api";
import { canManageTokens, commandRecoveryAvailable, principalCan, propertyAllowedActions, useWorkspace } from "../session";
import type { ClientCommandMetadata, CommandCapability, CommandRequest, PendingTokenCommand, RetainedTokenSecret, TokenDto, TokenTargetDto, TrackedCommandState } from "../types";
import { commandCapabilityBusinessLabel, CommandDialog, EmptyState, formatDateTime, InlineError, LoadingBlock, Modal, StatusBadge, tokenAccessCeilingLabel, tokenPermissionScopeLabel, usePersistentCommandRecovery, type CommandDialogProgress } from "../ui";

export const TOKEN_SECRET_BYTES = 32;
export type TokenLifecycleStatus = "ACTIVE" | "EXPIRED" | "REVOKED" | "ROTATED";

export function generateTokenSecret(fillRandomBytes: (bytes: Uint8Array) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)): string {
  const bytes = fillRandomBytes(new Uint8Array(TOKEN_SECRET_BYTES));
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== TOKEN_SECRET_BYTES) {
    throw new RangeError(`Token secret entropy must contain exactly ${TOKEN_SECRET_BYTES} bytes`);
  }
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `qtp_${btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

export function tokenLifecycleStatus(token: TokenDto, now = new Date()): TokenLifecycleStatus {
  if (token.replaced_by_id) return "ROTATED";
  if (token.revoked_at) return "REVOKED";
  if (new Date(token.expires_at).getTime() <= now.getTime()) return "EXPIRED";
  return "ACTIVE";
}

export function tokenLifecycleStatusLabel(status: TokenLifecycleStatus): string {
  if (status === "ACTIVE") return "有效";
  if (status === "EXPIRED") return "已过期";
  if (status === "REVOKED") return "已撤销";
  return "已轮换";
}

export function tokenRotationRelationshipLabel(token: Pick<TokenDto, "rotated_from_id" | "replaced_by_id">): string {
  if (token.rotated_from_id && token.replaced_by_id) return "由旧密钥轮换生成，现已由新密钥替换";
  if (token.replaced_by_id) return "已由新密钥替换";
  if (token.rotated_from_id) return "由旧密钥轮换生成";
  return "初始签发";
}

export function tokenCommandCeilingOptions(
  targetCommandGrants: readonly CommandCapability[],
  callerAllowedActions: ReadonlySet<CommandCapability>,
  currentCommandCeiling?: readonly CommandCapability[]
): CommandCapability[] {
  const current = currentCommandCeiling ? new Set(currentCommandCeiling) : undefined;
  return targetCommandGrants.filter((commandType, index) => targetCommandGrants.indexOf(commandType) === index
    && !isCredentialManagement(commandType)
    && callerAllowedActions.has(commandType)
    && (!current || current.has(commandType)));
}

export function tokenCommandCeilingForSubmit(
  accessCeiling: "READ" | "WRITE",
  selectedCommands: readonly CommandCapability[]
): CommandCapability[] {
  if (accessCeiling === "READ") return [];
  return [...new Set(selectedCommands)].filter(command => !isCredentialManagement(command));
}

export const operatorTokenCommands = [
  "CREATE_MEMBER", "CREATE_MEMBERSHIP_ORDER", "RECORD_MEMBERSHIP_PAYMENT", "CORRECT_MEMBERSHIP_PAYMENT",
  "ACTIVATE_MEMBERSHIP_ORDER", "CANCEL_MEMBERSHIP_ORDER", "CREATE_ORDER", "MANAGE_ORDER_OCCUPANTS", "RESCHEDULE_STAY", "EXTEND_STAY",
  "SHORTEN_STAY", "MOVE_UNIT", "REPRICE_ORDER", "CANCEL_ORDER", "MARK_NO_SHOW", "REVOKE_CHECK_IN",
  "LOCK_MAINTENANCE", "RELEASE_MAINTENANCE", "RECORD_COLLECTION", "RECORD_REFUND", "REVERSE_FACT",
  "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP", "CHECK_IN", "CHECK_OUT", "COMPLETE_STAY",
  "CORRECT_MEMBER_ENTITLEMENT_BALANCE"
] as const satisfies readonly CommandCapability[];

export const tokenCommandGroups = [
  { title: "客户留存款（需明确授权）", commands: ["RETAIN_ORDER_FUNDS", "APPLY_RETAINED_FUNDS", "RELEASE_RETAINED_FUNDS", "REFUND_RETAINED_FUNDS"] },
  { title: "会员与会籍", commands: ["CREATE_MEMBER", "CREATE_MEMBERSHIP_ORDER", "RECORD_MEMBERSHIP_PAYMENT", "CORRECT_MEMBERSHIP_PAYMENT", "ACTIVATE_MEMBERSHIP_ORDER", "CANCEL_MEMBERSHIP_ORDER", "CONVERT_STAY_COLLECTIONS_TO_MEMBERSHIP", "CORRECT_MEMBER_ENTITLEMENT_BALANCE"] },
  { title: "住宿订单", commands: ["CREATE_ORDER", "MANAGE_ORDER_OCCUPANTS", "RESCHEDULE_STAY", "EXTEND_STAY", "SHORTEN_STAY", "MOVE_UNIT", "REPRICE_ORDER", "CANCEL_ORDER", "MARK_NO_SHOW", "REVOKE_CHECK_IN", "CHECK_IN", "CHECK_OUT", "COMPLETE_STAY"] },
  { title: "住宿收退款", commands: ["RECORD_COLLECTION", "RECORD_REFUND", "REVERSE_FACT", "RELEASE_REVERSED_LODGING_ALLOCATION"] },
  { title: "房务", commands: ["LOCK_MAINTENANCE", "RELEASE_MAINTENANCE", "COMPLETE_CLEANING"] },
  { title: "管理员纠错", commands: ["CORRECT_ORDER_OCCUPANT", "CORRECT_HISTORICAL_STAY_ARRANGEMENTS", "CORRECT_MEMBER_PROFILE", "CORRECT_MEMBERSHIP_EFFECTIVE_DATE", "BACKFILL_HISTORICAL_MEMBERSHIP", "VOID_ERRONEOUS_MEMBERSHIP_AND_RECONVERT_STAY", "REVOKE_CHECK_OUT"] },
  { title: "服务号与核销（逐项授权）", commands: ["MANAGE_WECHAT_BOOKINGS", "MANAGE_WECHAT_BINDINGS", "RECONCILE_ORIGINAL_BILL"] },
  { title: "管理员业务（逐项授权）", commands: ["MANAGE_ROOM_CATALOG", "MANAGE_MEMBERSHIP_CATALOG", "DELETE_MEMBER", "MANAGE_MEMBER_NOTIFICATIONS", "REPAIR_EXISTING_MEMBERSHIP"] }
] as const satisfies readonly { title: string; commands: readonly CommandCapability[] }[];

export function selectOperatorTokenCommands(current: readonly CommandCapability[], options: readonly CommandCapability[], checked: boolean): CommandCapability[] {
  const eligible = new Set(options.filter((command) => (operatorTokenCommands as readonly CommandCapability[]).includes(command)));
  return checked
    ? [...new Set([...current, ...options.filter((command) => eligible.has(command))])]
    : current.filter((command) => !eligible.has(command));
}

export function tokenHistoricalReadCeilingHint(token: Pick<TokenDto, "historicalReadCeilingPreserved">): string | null {
  return token.historicalReadCeilingPreserved ? "系统保留历史结果查询与恢复范围" : null;
}

type NewRetainedTokenSecret = Pick<RetainedTokenSecret, "propertyId" | "operation" | "label" | "value">;

export function updateMatchingRetainedSecret(
  current: RetainedTokenSecret | undefined,
  operationId: string,
  patch: Partial<Omit<RetainedTokenSecret, "operationId">>
): RetainedTokenSecret | undefined {
  return current?.operationId === operationId ? { ...current, ...patch } : current;
}

export function updateMatchingRetainedSecretForAttempt(
  current: RetainedTokenSecret | undefined,
  operationId: string,
  activeAttemptId: string | undefined,
  progressAttemptId: string,
  patch: Partial<Omit<RetainedTokenSecret, "operationId">>
): RetainedTokenSecret | undefined {
  if (activeAttemptId !== progressAttemptId) return current;
  return updateMatchingRetainedSecret(current, operationId, patch);
}

export function retainedTokenCommandUnresolved(secret: RetainedTokenSecret): boolean {
  return trackedCommandUnresolved(secret.state);
}

function trackedCommandUnresolved(state: TrackedCommandState): boolean {
  return state === "PREVIEWING" || state === "PREVIEW_UNKNOWN" || state === "PREVIEWED" || state === "CONFIRMING" || state === "UNKNOWN";
}

interface TrackedCommandPatch {
  state: TrackedCommandState;
  previewMetadata?: ClientCommandMetadata;
  previewId?: string;
  confirmationKey?: string;
}

interface TokenCommandDialogState {
  request: CommandRequest;
  operationId: string;
  attemptId: string;
  initialPreviewMetadata?: ClientCommandMetadata;
  initialConfirmationKey?: string;
}

function trackedPatch(progress: CommandDialogProgress): TrackedCommandPatch {
  if (progress.state === "PREVIEWING") return { state: "PREVIEWING", previewMetadata: progress.previewMetadata };
  if (progress.state === "PREVIEW_UNKNOWN") return { state: "PREVIEW_UNKNOWN", previewMetadata: progress.previewMetadata };
  if (progress.state === "PREVIEW_FAILED") return { state: "NOT_EXECUTED", previewMetadata: progress.previewMetadata };
  if (progress.state === "PREVIEWED") {
    return { state: "PREVIEWED", previewMetadata: progress.previewMetadata, previewId: progress.previewId };
  }
  if (progress.state === "CONFIRMING") {
    return { state: "CONFIRMING", previewId: progress.previewId, confirmationKey: progress.confirmationKey };
  }
  if (progress.state === "FAILED_NOT_EXECUTED") return { state: "NOT_EXECUTED", confirmationKey: progress.confirmationKey };
  if (progress.state === "UNKNOWN") return { state: "UNKNOWN", confirmationKey: progress.confirmationKey };
  return {
    state: progress.receipt.businessCommitted ? "EXECUTED" : "NOT_EXECUTED",
    confirmationKey: progress.confirmationKey
  };
}

export async function coordinateTokenPreviewProgress(
  request: CommandRequest,
  progress: CommandDialogProgress,
  coordinate: (request: CommandRequest, progress: CommandDialogProgress) => boolean | Promise<boolean>
): Promise<boolean> {
  if (progress.state !== "PREVIEWING") return true;
  return coordinate(request, progress);
}

function toLocalDateTimeInput(value: Date | string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function defaultExpiration(): string {
  return toLocalDateTimeInput(new Date(Date.now() + 90 * 24 * 60 * 60 * 1000));
}

function SecretValue({ value }: { value: string }) {
  const [copyStatus, setCopyStatus] = useState("");
  const [copyPending, setCopyPending] = useState(false);
  const copyAttempt = useRef(0);
  const copyInFlight = useRef(false);

  useEffect(() => {
    copyInFlight.current = false;
    setCopyPending(false);
    setCopyStatus("");
    return () => { copyAttempt.current += 1; };
  }, [value]);

  async function copy() {
    if (copyInFlight.current) return;
    copyInFlight.current = true;
    const attempt = ++copyAttempt.current;
    setCopyPending(true);
    setCopyStatus("");
    try {
      await navigator.clipboard.writeText(value);
      if (copyAttempt.current === attempt) setCopyStatus("已复制");
    } catch {
      if (copyAttempt.current === attempt) setCopyStatus("复制失败，请手动保存");
    } finally {
      if (copyAttempt.current === attempt) {
        copyInFlight.current = false;
        setCopyPending(false);
      }
    }
  }

  return (
    <div className="token-secret-value">
      <label>一次性访问密钥（Token）
        <input value={value} readOnly spellCheck={false} autoComplete="off" />
      </label>
      <button className="button button-secondary" type="button" disabled={copyPending} onClick={() => void copy()}><Copy aria-hidden="true" size={16} />{copyPending ? "复制中…" : copyStatus === "已复制" ? "已复制" : "复制"}</button>
      {copyStatus ? <p className={`token-copy-feedback${copyStatus !== "已复制" ? " is-error" : ""}`} aria-hidden="true">{copyStatus}</p> : null}
      <span className="sr-status" aria-live="polite">{copyPending ? "正在复制" : copyStatus}</span>
    </div>
  );
}

function tokenOperationLabel(operation: "ISSUE" | "ROTATE"): string {
  return operation === "ISSUE" ? "签发访问密钥" : "轮换访问密钥";
}

function tokenCommandStateText(state: TrackedCommandState): string {
  if (state === "LOCAL_ONLY") return "待提交";
  if (state === "PREVIEWING") return "正在核对";
  if (state === "PREVIEW_UNKNOWN") return "核对中断，请继续处理";
  if (state === "PREVIEWED") return "待确认";
  if (state === "CONFIRMING") return "正在提交";
  if (state === "UNKNOWN") return "提交结果待查询";
  if (state === "EXECUTED") return "已完成";
  return "未写入";
}

function tokenRequestLabel(request: CommandRequest): string {
  if (request.commandType === "ISSUE_TOKEN") return "签发访问密钥";
  if (request.commandType === "ROTATE_TOKEN") return "轮换访问密钥";
  if (request.commandType === "REVOKE_TOKEN") return "撤销访问密钥";
  return request.title;
}

function TokenSecretDialog({ operation, token, accessGrant, targets, callerAllowedActions, onClose, onSubmit }: {
  operation: "ISSUE" | "ROTATE";
  token?: TokenDto;
  accessGrant: "READ" | "WRITE";
  targets: readonly TokenTargetDto[];
  callerAllowedActions: ReadonlySet<CommandCapability>;
  onClose: () => void;
  onSubmit: (request: CommandRequest, retained: NewRetainedTokenSecret) => void;
}) {
  const { principal, propertyId } = useWorkspace();
  const [label, setLabel] = useState(token?.label ?? "External agent");
  const [subjectId, setSubjectId] = useState(() => token?.subjectId ?? targets.find((target) => target.subjectId === principal.subjectId)?.subjectId ?? targets[0]?.subjectId ?? "");
  const [accessCeiling, setAccessCeiling] = useState<"READ" | "WRITE">(token?.access_ceiling ?? "READ");
  const [expiresAt, setExpiresAt] = useState(() => token ? toLocalDateTimeInput(token.expires_at) : defaultExpiration());
  const [secret] = useState(() => generateTokenSecret());
  const [selectedCommandCeiling, setSelectedCommandCeiling] = useState<CommandCapability[]>(() => token?.commandCeiling ?? []);
  const [saved, setSaved] = useState(false);
  const [validationError, setValidationError] = useState<unknown>();
  const isIssue = operation === "ISSUE";
  const selectedTarget = targets.find((target) => target.subjectId === subjectId);
  const canGrantWriteAccess = accessGrant === "WRITE" && selectedTarget?.accessLevel === "WRITE";
  const commandOptions = tokenCommandCeilingOptions(
    token ? token.commandCeiling : selectedTarget?.commandGrants ?? [],
    callerAllowedActions,
    token?.commandCeiling
  );
  const commandOptionKey = commandOptions.join("|");
  const availableOperatorCommands = commandOptions.filter((command) => (operatorTokenCommands as readonly CommandCapability[]).includes(command));
  const allOperatorSelected = availableOperatorCommands.length > 0 && availableOperatorCommands.every((command) => selectedCommandCeiling.includes(command));

  useEffect(() => {
    if (accessCeiling === "WRITE" && !canGrantWriteAccess) setAccessCeiling("READ");
  }, [accessCeiling, canGrantWriteAccess]);

  useEffect(() => {
    const allowed = new Set(commandOptions);
    setSelectedCommandCeiling((current) => {
      const filtered = current.filter((commandType) => allowed.has(commandType));
      return isIssue || current.length > 0 ? filtered : commandOptions;
    });
  }, [commandOptionKey, isIssue]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setValidationError(undefined);
    if (!saved) {
      setValidationError(new Error("请先确认已安全保存一次性访问密钥"));
      return;
    }
    if (isIssue && !label.trim()) {
      setValidationError(new Error("请填写密钥名称"));
      return;
    }
    if (!isIssue && !token) {
      setValidationError(new Error("要轮换的访问密钥不存在"));
      return;
    }
    if (isIssue && !selectedTarget) {
      setValidationError(new Error("请选择使用访问密钥的账号"));
      return;
    }
    const expiration = new Date(expiresAt);
    if (Number.isNaN(expiration.getTime()) || expiration.getTime() <= Date.now()) {
      setValidationError(new Error("访问密钥的到期时间必须晚于当前时间"));
      return;
    }
    const request: CommandRequest = isIssue ? {
      commandType: "ISSUE_TOKEN",
      title: "签发访问密钥",
      description: "确认后，外部系统可以使用这把密钥，在授权范围内访问本物业数据。",
      input: {
        propertyId,
        subjectId,
        label: label.trim(),
        accessCeiling,
        commandCeiling: tokenCommandCeilingForSubmit(accessCeiling, selectedCommandCeiling),
        expiresAt: expiration.toISOString(),
        tokenSecret: secret
      }
    } : {
      commandType: "ROTATE_TOKEN",
      title: "轮换访问密钥",
      description: "确认后，旧访问密钥立即失效，新访问密钥生效。",
      input: {
        propertyId,
        tokenId: token!.id,
        commandCeiling: tokenCommandCeilingForSubmit(token!.access_ceiling, selectedCommandCeiling),
        expiresAt: expiration.toISOString(),
        tokenSecret: secret
      }
    };
    onSubmit(request, {
      propertyId,
      operation,
      label: isIssue ? label.trim() : token!.label,
      value: secret
    });
  }

  return (
    <Modal title={isIssue ? "签发访问密钥" : "轮换访问密钥"} onClose={onClose} footer={null}>
      <form className="modal-form" onSubmit={submit}>
        <InlineError error={validationError} title="无法继续" />
        <div className="form-grid">
          {isIssue ? <div className="access-form-field"><div className="access-field-label"><label htmlFor="token-subject">使用账号</label><InfoHint label="使用账号说明" text="外部系统以此账号访问本物业，权限不能超过该账号及你能授予的范围。" /></div>
            <select data-copilot="draft" id="token-subject" value={subjectId} onChange={(event) => setSubjectId(event.target.value)} required>
              {targets.map((target) => <option key={target.subjectId} value={target.subjectId}>{target.displayName} · {tokenAccessCeilingLabel(target.accessLevel)}</option>)}
            </select>
          </div> : (
            <dl className="token-operation-context"><div><dt>使用账号</dt><dd>{token?.displayName}</dd></div></dl>
          )}
          {isIssue ? <label htmlFor="token-label">密钥名称<input data-copilot="draft" id="token-label" value={label} onChange={(event) => setLabel(event.target.value)} required maxLength={200} /></label> : (
            <dl className="token-operation-context"><div><dt>密钥名称</dt><dd>{token?.label}</dd></div><div><dt>当前访问范围</dt><dd>{tokenPermissionScopeLabel(token?.access_ceiling, token?.commandCeiling)}</dd></div></dl>
          )}
          {isIssue ? <div className="access-form-field"><div className="access-field-label"><label htmlFor="token-access-ceiling">访问范围</label><InfoHint label="访问范围说明" text="只读密钥不能修改业务数据；可写密钥也只能执行下方明确勾选的操作。" /></div>
            <select data-copilot="draft" id="token-access-ceiling" value={accessCeiling} onChange={(event) => setAccessCeiling(event.target.value as "READ" | "WRITE")}>
              <option value="READ">只读</option>
              {canGrantWriteAccess ? <option value="WRITE">可写</option> : null}
            </select>
          </div> : null}
          {(isIssue ? accessCeiling : token?.access_ceiling) === "WRITE" ? (
            <fieldset className="span-two token-command-ceiling">
              <legend><span className="access-field-label">允许操作<InfoHint label="允许操作说明" text="仅列出使用账号拥有、你可以授权且当前密钥允许的操作。未勾选的操作不能通过这把密钥执行。" /></span></legend>
              {!commandOptions.length ? <p>当前没有可授权的业务操作；这把访问密钥将不能修改业务数据。</p> : <>
                {availableOperatorCommands.length > 0 ? <label className="check-row token-command-select-all">
                  <input type="checkbox" checked={allOperatorSelected} onChange={(event) => setSelectedCommandCeiling((current) => selectOperatorTokenCommands(current, commandOptions, event.target.checked))} />
                  <span>全选常用员工操作 <small>{availableOperatorCommands.length} 项</small></span>
                </label> : null}
                <div className="token-command-groups">
                  {tokenCommandGroups.map((group) => {
                    const commands = group.commands.filter((command) => commandOptions.includes(command));
                    return commands.length ? <section className="token-command-group" key={group.title} aria-label={group.title}>
                      <h3>{group.title}</h3>
                      <div className="token-command-items">{commands.map((commandType) => <label className="check-row" key={commandType}>
                        <input type="checkbox" checked={selectedCommandCeiling.includes(commandType)} onChange={(event) => setSelectedCommandCeiling((current) => event.target.checked
                          ? [...current, commandType]
                          : current.filter((candidate) => candidate !== commandType))} />
                        <span>{commandCapabilityBusinessLabel(commandType)}</span>
                      </label>)}</div>
                    </section> : null;
                  })}
                </div>
              </>}
            </fieldset>
          ) : null}
          <label htmlFor="token-expires-at">到期时间<input data-copilot="draft" id="token-expires-at" type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} required /></label>
          <SecretValue value={secret} />
          <label className="token-saved-confirmation"><input type="checkbox" checked={saved} onChange={(event) => setSaved(event.target.checked)} required /><span>我已安全保存一次性访问密钥；关闭后服务端无法找回。</span></label>
        </div>
        <div className="form-actions"><button type="button" className="button button-secondary" onClick={onClose}>取消</button><button type="submit" data-copilot-human className="button button-primary" disabled={!saved}>下一步</button></div>
      </form>
    </Modal>
  );
}

function RetainedSecretPanel({ secret, onClear, onRecover }: {
  secret: RetainedTokenSecret;
  onClear: () => void;
  onRecover?: () => void;
}) {
  const unresolved = retainedTokenCommandUnresolved(secret);
  const stateText: Record<RetainedTokenSecret["state"], string> = {
    LOCAL_ONLY: "这把密钥还没有提交。请继续完成操作，或关闭后重新开始。",
    PREVIEWING: "正在核对本次访问密钥操作。",
    PREVIEW_UNKNOWN: "核对过程中断，请继续处理；系统不会重复生成密钥。",
    PREVIEWED: "已完成核对，等待最终确认。",
    CONFIRMING: "正在提交本次访问密钥操作。",
    UNKNOWN: "提交结果暂时不确定，请查询刚才的结果。",
    EXECUTED: "访问密钥操作已完成。确认外部系统已保存密钥后，可以清除本机显示。",
    NOT_EXECUTED: "本次访问密钥操作没有写入，可以清除本机显示后重新开始。"
  };
  return (
    <section className="retained-secret-panel" aria-labelledby="retained-secret-heading">
      <div className="retained-secret-heading"><KeyRound aria-hidden="true" size={20} /><div><h2 id="retained-secret-heading">一次性密钥待清除</h2><p>{stateText[secret.state]}</p></div></div>
      <dl className="retained-secret-meta"><div><dt>操作</dt><dd>{tokenOperationLabel(secret.operation)}</dd></div><div><dt>处理状态</dt><dd>{tokenCommandStateText(secret.state)}</dd></div><div><dt>密钥名称</dt><dd>{secret.label}</dd></div></dl>
      <SecretValue value={secret.value} />
      <div className="retained-secret-actions">
        {unresolved && onRecover && (secret.confirmationKey || secret.previewMetadata) ? <button className="button button-secondary" type="button" onClick={onRecover}><RefreshCw aria-hidden="true" size={16} />继续处理</button> : null}
        <button className="button button-danger" type="button" onClick={onClear} disabled={unresolved}><Trash2 aria-hidden="true" size={16} />已保存，清除本机显示</button>
      </div>
    </section>
  );
}

function PendingTokenCommandPanel({ pending, onRecover, onClear }: {
  pending: PendingTokenCommand;
  onRecover?: () => void;
  onClear: () => void;
}) {
  const unresolved = trackedCommandUnresolved(pending.state);
  return (
    <section className="retained-secret-panel" aria-labelledby="pending-token-command-heading">
      <div className="retained-secret-heading"><ShieldOff aria-hidden="true" size={20} /><div><h2 id="pending-token-command-heading">访问密钥操作待完成</h2><p>有一项访问密钥操作还需要继续处理。系统会查询原操作结果，不会重复提交。</p></div></div>
      <dl className="retained-secret-meta"><div><dt>操作</dt><dd>{tokenRequestLabel(pending.request)}</dd></div><div><dt>处理状态</dt><dd>{tokenCommandStateText(pending.state)}</dd></div></dl>
      <div className="retained-secret-actions">
        {unresolved && onRecover && (pending.confirmationKey || pending.previewMetadata) ? <button className="button button-secondary" type="button" onClick={onRecover}><RefreshCw aria-hidden="true" size={16} />继续处理</button> : null}
        <button className="button button-secondary" type="button" onClick={onClear} disabled={unresolved}>清除记录</button>
      </div>
    </section>
  );
}

export function TokensPage() {
  const {
    principal,
    propertyId,
    retainedTokenSecret,
    setRetainedTokenSecret,
    pendingTokenCommand,
    setPendingTokenCommand
  } = useWorkspace();
  const [tokens, setTokens] = useState<TokenDto[]>([]);
  const [targets, setTargets] = useState<TokenTargetDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [refreshToken, setRefreshToken] = useState(0);
  const [secretAction, setSecretAction] = useState<{ operation: "ISSUE" | "ROTATE"; token?: TokenDto }>();
  const [command, setCommand] = useState<TokenCommandDialogState>();
  const activeCommandAttemptRef = useRef<string | undefined>(undefined);
  const accessGrant = principal.propertyAccess[propertyId] ?? "READ";
  const callerAllowedActions = propertyAllowedActions(principal, propertyId);
  const canManage = canManageTokens(principal, propertyId);
  const canIssue = principalCan(principal, propertyId, "ISSUE_TOKEN");
  const canRotate = principalCan(principal, propertyId, "ROTATE_TOKEN");
  const canRevoke = principalCan(principal, propertyId, "REVOKE_TOKEN");
  const retainedRecoverable = commandRecoveryAvailable(principal, propertyId, retainedTokenSecret?.command.commandType);
  const pendingRecoverable = commandRecoveryAvailable(principal, propertyId, pendingTokenCommand?.request.commandType);
  const commandRecovery = usePersistentCommandRecovery({
    subjectId: principal.subjectId,
    scopeId: `property:${propertyId}`
  });

  useEffect(() => {
    let current = true;
    if (!canManage) {
      setLoading(false);
      setError(undefined);
      setTokens([]);
      setTargets([]);
      return () => { current = false; };
    }
    setLoading(true);
    setError(undefined);
    setTokens([]);
    setTargets([]);
    Promise.all([
      api.tokens(propertyId),
      canIssue ? api.tokenTargets(propertyId) : Promise.resolve({ subjects: [] })
    ])
      .then(([tokensResponse, targetsResponse]) => {
        if (!current) return;
        setTokens(tokensResponse.tokens);
        setTargets(targetsResponse.subjects);
      })
      .catch((nextError) => current && setError(nextError))
      .finally(() => current && setLoading(false));
    return () => { current = false; };
  }, [canIssue, canManage, propertyId, refreshToken]);

  useEffect(() => () => {
    activeCommandAttemptRef.current = undefined;
  }, []);

  const counts = useMemo(() => tokens.reduce<Record<TokenLifecycleStatus, number>>((result, token) => {
    result[tokenLifecycleStatus(token)] += 1;
    return result;
  }, { ACTIVE: 0, EXPIRED: 0, REVOKED: 0, ROTATED: 0 }), [tokens]);

  const issueUnavailableReason = loading ? "正在读取访问密钥，请稍候。"
    : error ? "读取失败，刷新成功后才能签发访问密钥。"
    : !canIssue ? "当前账号没有签发访问密钥的权限。"
    : commandRecovery.blocked ? "请先处理本物业未完成的操作，再签发访问密钥。"
    : retainedTokenSecret ? "请先完成上方密钥操作，并确认已保存后清除本机显示。"
    : pendingTokenCommand ? "请先处理上方未完成的访问密钥操作。"
    : targets.length === 0 ? "暂无可使用的账号，当前无法签发访问密钥。" : null;

  function openCommand(nextCommand: Omit<TokenCommandDialogState, "attemptId">) {
    const attemptId = crypto.randomUUID();
    activeCommandAttemptRef.current = attemptId;
    setCommand({ ...nextCommand, attemptId });
  }

  function closeCommand(attemptId: string) {
    if (activeCommandAttemptRef.current !== attemptId) return;
    activeCommandAttemptRef.current = undefined;
    setCommand(undefined);
  }

  function submitSecretCommand(request: CommandRequest, retained: NewRetainedTokenSecret) {
    if (!principalCan(principal, propertyId, request.commandType as CommandCapability)) return;
    const operationId = crypto.randomUUID();
    setRetainedTokenSecret({ ...retained, operationId, command: request, state: "LOCAL_ONLY" });
    setSecretAction(undefined);
    openCommand({ request, operationId });
  }

  function applySecretProgress(operationId: string, attemptId: string, progress: CommandDialogProgress) {
    if (activeCommandAttemptRef.current !== attemptId) return;
    const patch = trackedPatch(progress);
    setRetainedTokenSecret((current) => updateMatchingRetainedSecretForAttempt(
      current,
      operationId,
      activeCommandAttemptRef.current,
      attemptId,
      patch
    ));
    setPendingTokenCommand((current) => (
      activeCommandAttemptRef.current === attemptId && current?.operationId === operationId ? { ...current, ...patch } : current
    ));
    if (progress.state === "RESOLVED" && progress.receipt.businessCommitted) {
      setRefreshToken((value) => value + 1);
    }
  }

  async function trackTokenProgress(
    activeCommand: TokenCommandDialogState,
    progress: CommandDialogProgress
  ): Promise<boolean> {
    applySecretProgress(activeCommand.operationId, activeCommand.attemptId, progress);
    return coordinateTokenPreviewProgress(activeCommand.request, progress, commandRecovery.track);
  }

  function recoverRetainedSecret() {
    if (!retainedRecoverable || !retainedTokenSecret || (!retainedTokenSecret.confirmationKey && !retainedTokenSecret.previewMetadata)) return;
    openCommand({
      request: retainedTokenSecret.command,
      operationId: retainedTokenSecret.operationId,
      ...(retainedTokenSecret.previewMetadata ? { initialPreviewMetadata: retainedTokenSecret.previewMetadata } : {}),
      ...(retainedTokenSecret.confirmationKey ? { initialConfirmationKey: retainedTokenSecret.confirmationKey } : {})
    });
  }

  function recoverPendingTokenCommand() {
    if (!pendingRecoverable || !pendingTokenCommand || (!pendingTokenCommand.confirmationKey && !pendingTokenCommand.previewMetadata)) return;
    openCommand({
      request: pendingTokenCommand.request,
      operationId: pendingTokenCommand.operationId,
      ...(pendingTokenCommand.previewMetadata ? { initialPreviewMetadata: pendingTokenCommand.previewMetadata } : {}),
      ...(pendingTokenCommand.confirmationKey ? { initialConfirmationKey: pendingTokenCommand.confirmationKey } : {})
    });
  }

  function revoke(token: TokenDto) {
    if (!canRevoke) return;
    const operationId = crypto.randomUUID();
    const request: CommandRequest = {
      commandType: "REVOKE_TOKEN",
      title: "撤销访问密钥",
      description: "确认后，这把访问密钥立即失效，外部系统不能再用它访问系统。",
      input: { propertyId, tokenId: token.id }
    };
    setPendingTokenCommand({ operationId, request, state: "LOCAL_ONLY" });
    openCommand({ request, operationId });
  }

  return (
    <div className="tokens-page">
      <header className="page-heading page-heading-actions">
        <div className="access-page-title"><h1>智能体与外部访问</h1><InfoHint label="访问密钥说明" text="管理外部系统使用的访问密钥（Token）、允许操作和有效期。轮换会让旧密钥立即失效，撤销后不可继续使用。" /></div>
        <div className="token-page-actions"><button data-copilot="open" className="button button-secondary" type="button" onClick={() => setRefreshToken((value) => value + 1)} disabled={loading || !canManage}><RefreshCw className={loading ? "spin" : ""} aria-hidden="true" size={17} />刷新</button><button data-copilot="open" className="button button-primary" type="button" onClick={() => setSecretAction({ operation: "ISSUE" })} aria-describedby={issueUnavailableReason ? "token-issue-reason" : undefined} disabled={!canIssue || loading || Boolean(error) || commandRecovery.blocked || Boolean(retainedTokenSecret) || Boolean(pendingTokenCommand) || targets.length === 0}><KeyRound aria-hidden="true" size={17} />签发密钥</button></div>
      </header>
      {issueUnavailableReason ? <p className="token-issue-reason" id="token-issue-reason" role="status">{issueUnavailableReason}</p> : null}

      <InlineError error={commandRecovery.error} title="本物业有操作需要先处理" />
      {commandRecovery.blocked ? <section className="recovery-bar" role="status" aria-live="polite" data-testid="token-property-recovery-blocked">
        <div><strong>请先处理本物业未完成的操作</strong><p>访问密钥操作尚未发送。处理完原操作或报价后，再返回这里继续。</p></div>
        <Link className="button button-secondary" to="/">前往房态处理</Link>
      </section> : null}
      {retainedTokenSecret && !command ? <RetainedSecretPanel secret={retainedTokenSecret} onClear={() => setRetainedTokenSecret(undefined)} {...(retainedRecoverable ? { onRecover: recoverRetainedSecret } : {})} /> : null}
      {pendingTokenCommand && !command ? <PendingTokenCommandPanel pending={pendingTokenCommand} {...(pendingRecoverable ? { onRecover: recoverPendingTokenCommand } : {})} onClear={() => setPendingTokenCommand(undefined)} /> : null}
      {!canManage ? <div className="token-readonly-notice" data-copilot-restriction><ShieldOff aria-hidden="true" size={18} /><p>当前账号没有管理本物业访问密钥的权限，请联系管理员。</p></div> : null}

      <section className="token-principal-band" aria-label="访问密钥与权限汇总">
        <div><span>当前工作人员</span><strong>{principal.displayName}</strong></div>
        <div><span>物业授权</span><StatusBadge value={tokenAccessCeilingLabel(accessGrant)} /></div>
        <div><span>密钥管理</span><strong>{canManage ? "有管理权限" : "无管理权限"}</strong></div>
        <div className="token-counts"><span>有效 {counts.ACTIVE}</span><span>已过期 {counts.EXPIRED}</span><span>已撤销 {counts.REVOKED}</span><span>已轮换 {counts.ROTATED}</span></div>
      </section>

      <InlineError context="read" error={error} title="无法载入访问密钥" />
      {loading ? <LoadingBlock label="正在载入访问密钥" /> : error ? null : tokens.length ? (
        <div className="table-region token-table-region" role="region" aria-label="本物业访问密钥" tabIndex={0}>
          <table className="data-table token-table">
            <thead><tr><th scope="col">密钥名称</th><th scope="col">使用账号</th><th scope="col">访问范围</th><th scope="col">状态</th><th scope="col">到期时间</th><th scope="col">详细信息</th><th scope="col" className="token-actions-heading">操作</th></tr></thead>
            <tbody>{tokens.map((token) => {
              const status = tokenLifecycleStatus(token);
              const revoked = status === "REVOKED" || status === "ROTATED";
              const historicalReadCeilingHint = tokenHistoricalReadCeilingHint(token);
              return <tr key={token.id} data-copilot-group={`${token.label} · ${token.displayName}`}>
                <th scope="row" className="token-name-cell"><strong>{token.label}</strong></th>
                <td className="token-subject-cell" data-label="使用账号"><strong>{token.displayName}</strong></td>
                <td className="token-access-cell" data-label="访问范围"><StatusBadge value={tokenAccessCeilingLabel(token.access_ceiling)} /></td>
                <td className="token-status-cell"><StatusBadge value={tokenLifecycleStatusLabel(status)} /></td>
                <td className="token-expiry-cell" data-label="到期">{formatDateTime(token.expires_at)}</td>
                <td className="token-detail-cell"><details className="token-permissions"><summary>权限与轮换详情</summary><dl>
                  <div><dt>允许操作</dt><dd>{token.commandCeiling.length ? token.commandCeiling.map(commandCapabilityBusinessLabel).join("、") : "无写入能力"}</dd></div>
                  {historicalReadCeilingHint ? <div><dt>历史查询</dt><dd>{historicalReadCeilingHint}</dd></div> : null}
                  <div><dt>轮换记录</dt><dd>{tokenRotationRelationshipLabel(token)}</dd></div>
                  <div><dt>签发时间</dt><dd>{formatDateTime(token.created_at)}</dd></div>
                  {token.revoked_at ? <div><dt>撤销时间</dt><dd>{formatDateTime(token.revoked_at)}</dd></div> : null}
                </dl></details></td>
                <td className="token-actions-cell"><div className="row-actions token-row-actions"><button data-copilot="open" className="button button-compact button-secondary" type="button" onClick={() => setSecretAction({ operation: "ROTATE", token })} disabled={!canRotate || revoked || commandRecovery.blocked || Boolean(retainedTokenSecret) || Boolean(pendingTokenCommand)} aria-label={`轮换访问密钥 ${token.label}`}>轮换</button><button data-copilot="open" className="button button-compact button-secondary danger-text-button" type="button" onClick={() => revoke(token)} disabled={!canRevoke || revoked || commandRecovery.blocked || Boolean(retainedTokenSecret) || Boolean(pendingTokenCommand)} aria-label={`撤销访问密钥 ${token.label}`}>撤销</button></div></td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      ) : canManage ? <EmptyState title="暂无访问密钥" detail="签发访问密钥，让外部系统在授权范围内连接本物业。" /> : null}

      {secretAction ? <TokenSecretDialog operation={secretAction.operation} {...(secretAction.token ? { token: secretAction.token } : {})} accessGrant={accessGrant} targets={targets} callerAllowedActions={callerAllowedActions} onClose={() => setSecretAction(undefined)} onSubmit={submitSecretCommand} /> : null}
      {command ? <CommandDialog
        request={command.request}
        onClose={() => closeCommand(command.attemptId)}
        {...(command.initialPreviewMetadata ? { initialPreviewMetadata: command.initialPreviewMetadata } : {})}
        {...(command.initialConfirmationKey ? { initialConfirmationKey: command.initialConfirmationKey } : {})}
        writeBlocked={commandRecovery.blocked}
        writeBlockedReason="本物业还有未完成的操作或报价，请先前往房态处理。"
        onProgress={(progress: CommandDialogProgress) => trackTokenProgress(command, progress)}
      /> : null}
    </div>
  );
}
