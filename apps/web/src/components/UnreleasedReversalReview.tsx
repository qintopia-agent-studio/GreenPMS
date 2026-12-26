import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { formatMinor, InlineError } from "../uiBasic";

type Result = Awaited<ReturnType<typeof api.unreleasedReversals>>;
type Preview = Awaited<ReturnType<typeof api.reconcileReversal>>;

function OriginalRelease({receipt}: {receipt: Result["originalReleaseReceipts"][number]}) {
  return <p role="status">原冲销时已释放 {formatMinor(receipt.amountMinor, "CNY")}，流水 {receipt.reference}，
    经办账号 {receipt.actor}，原回执 {receipt.receiptId}。</p>;
}

function PostedRelease({receipt}: {receipt: Result["standaloneReleaseReceipts"][number]}) {
  return <p role="status">已释放 {formatMinor(receipt.amountMinor, "CNY")} 至流水 {receipt.reference}，
    可分配余额由 {formatMinor(receipt.beforeRemainingMinor, "CNY")} 变为 {formatMinor(receipt.remainingMinor, "CNY")}。
    经办账号 {receipt.actor}，释放回执 {receipt.receiptId}。</p>;
}

function ReleaseImpact({propertyId, orderId, item, blocked, refresh}: {
  propertyId: string; orderId: string; item: Result["items"][number];
  blocked: boolean; refresh: () => void;
}) {
  const [impact, setImpact] = useState<Awaited<ReturnType<typeof api.allocationReleaseImpact>>>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(false);
  const [record, setRecord] = useState<Awaited<ReturnType<typeof api.requestAllocationRelease>>>();
  const [receipt, setReceipt] = useState<Result["standaloneReleaseReceipts"][number]>();
  const posting = useRef(false);
  async function release() {
    if (!impact || loading || blocked || posting.current) return;
    posting.current = true;
    setLoading(true);
    setError(undefined);
    try {
      const result = await api.releaseAllocation(propertyId, orderId, item.billId, impact);
      setReceipt(result.receipt);
      refresh();
    } catch (e) {
      setError(e);
      // A lost reply can follow a successful commit. Read the durable receipt.
      if (!(e instanceof ApiError) || e.status >= 500) refresh();
    } finally {
      setLoading(false);
      posting.current = false;
    }
  }
  async function confirmRequest() {
    if (!impact || loading) return;
    setLoading(true);
    setError(undefined);
    try {
      setRecord(await api.requestAllocationRelease(propertyId, orderId, item.billId, impact));
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }
  async function readImpact() {
    setLoading(true);
    setError(undefined);
    setImpact(undefined);
    setRecord(undefined);
    try {
      setImpact(await api.allocationReleaseImpact(propertyId, orderId, item.billId, item.allocationId));
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }
  return <>
    <button data-copilot="open" type="button" className="button button-secondary" disabled={loading} aria-busy={loading} onClick={() => void readImpact()}>
      查看释放影响
    </button>
    {error ? <InlineError title={error instanceof ApiError && error.status === 403
      ? "本笔分配的办理权限未通过核验" : "未能完成本笔分配操作"} error={error} /> : null}
    {impact && <p role="status">当前可分配 {formatMinor(impact.currentRemainingMinor, "CNY")}，
      释放后可分配 {formatMinor(impact.projectedRemainingMinor, "CNY")}。确认后将以当前账号授权，把本笔房费退回本物业原流水。</p>}
    {impact && !receipt && !record && <button type="button" className="button button-secondary" data-copilot-human disabled={loading || blocked}
      onClick={() => void confirmRequest()}>确认提交本笔释放申请</button>}
    {record?.status === "RELEASED_AT_REVERSAL" && <OriginalRelease receipt={record.receipt} />}
    {record?.status === "REQUEST_RECORDED" && <p role="status">本次申请已记录，申请未变更余额。经办账号 {record.actor}，申请编号 {record.requestId}。</p>}
    {impact && !receipt && record?.status !== "RELEASED_AT_REVERSAL" && <button type="button"
      className="button button-primary" data-copilot-human disabled={loading || blocked} onClick={() => void release()}>确认只释放本笔</button>}
    {receipt && <PostedRelease receipt={receipt} />}
  </>;
}

function BillReview({
  propertyId,
  orderId,
  billId,
  reference,
  previewId,
  blocked,
  onPreview,
}: {
  propertyId: string;
  orderId: string;
  billId: string;
  reference: string;
  previewId: string | undefined;
  blocked: boolean;
  onPreview: () => void;
}) {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.allocationReviewStatus>>>();
  const [selected, setSelected] = useState("");
  const [error, setError] = useState<unknown>();
  const [saving, setSaving] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api
      .allocationReviewStatus(propertyId, orderId, billId, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setStatus(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e);
      });
    return () => controller.abort();
  }, [propertyId, orderId, billId, revision]);
  async function nominate() {
    if (!selected || saving || blocked) return;
    setSaving(true);
    setError(undefined);
    try {
      await api.requestAllocationReview(propertyId, orderId, billId, selected);
      setSelected("");
      refresh((n) => n + 1);
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section data-copilot-scope aria-busy={!status && !error} aria-label={`流水 ${reference} 复核`}>
      {error ? <InlineError error={error} title="未能核对复核申请" /> : null}
      {status?.mayRequest && (
        <>
          {status.nominated && (
            <p role="status" data-copilot-blocker={!selected && !status.singleAdmin && !status.mayReview || undefined}>
              已指定 {status.reviewers.find((r) => r.id === status.nominated)?.username ?? "复核账号"}
              ，请复核人登录后打开原单。
            </p>
          )}
          {status.reviewers.length ? (
            <>
              <label>
                {status.singleAdmin ? "指定复核人（可选）" : "指定复核人"}{" "}
                <select data-copilot="draft" aria-required={!status.singleAdmin && !status.mayReview && !status.nominated} value={selected} onChange={(e) => setSelected(e.target.value)}>
                  <option value="">请选择账号</option>
                  {status.reviewers.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.username}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="button button-secondary"
                data-copilot-human={!!selected || undefined} disabled={blocked || saving || !selected}
                onClick={() => void nominate()}
              >
                发起核销复核
              </button>
            </>
          ) : (
            status.singleAdmin ? null : <p data-copilot-blocker={!status.mayReview || undefined}>当前物业没有符合条件的复核人，请联系管理员核对权限。</p>
          )}
        </>
      )}
      {(status?.mayReview || status?.singleAdmin) && (
        <button data-copilot="open" type="button" className="button button-secondary" aria-controls={previewId} disabled={blocked} onClick={onPreview}>
          {status.singleAdmin ? "管理员单人纠错 · " : ""}预览流水 {reference} 核销
        </button>
      )}
    </section>
  );
}

export function UnreleasedReversalReview({
  admin,
  propertyId,
  orderId,
  onCommitted,
  blocked,
}: {
  admin: boolean;
  propertyId: string;
  orderId: string;
  onCommitted: () => void;
  blocked: boolean;
}) {
  const previewId = useId();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState<unknown>();
  const [actionError, setActionError] = useState<{ billId: string; error: unknown }>();
  const [preview, setPreview] = useState<{ billId: string; data: Preview }>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const alive = useRef(true);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (admin && !open) return;
    const controller = new AbortController();
    setError(undefined);
    void api
      .unreleasedReversals(propertyId, orderId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setResult(undefined);
          setError(e);
        }
      });
    return () => controller.abort();
  }, [admin, propertyId, orderId, open, revision]);
  async function act(billId: string, confirm = false) {
    if (pending.current || blocked) return;
    const ticket = confirm && preview?.billId === billId ? preview.data.ticket : undefined;
    if (confirm && !ticket) return;
    pending.current = true;
    setBusy(true);
    setActionError(undefined);
    setPreview(undefined);
    try {
      const data = await api.reconcileReversal(
        propertyId,
        orderId,
        billId,
        ticket ? { mode: "execute", confirmation: true, ticket } : { mode: "preview" },
      );
      if (!alive.current) return;
      if (data.status === "verified") {
        setRevision((n) => n + 1);
        onCommitted();
      } else setPreview({ billId, data });
    } catch (e) {
      if (alive.current) {
        setActionError({ billId, error: e });
        if (confirm) {
          setRevision((n) => n + 1);
          onCommitted();
        }
      }
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  if (!admin && ((!result && !error) || (error instanceof ApiError && error.status === 403))) return null;
  return (
    <details
      className="detail-disclosure"
      aria-busy={open && (busy || (!result && !error))}
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) setPreview(undefined);
      }}
    >
      <summary>核对已冲销的企微收款占用</summary>
      {error ? (
        <InlineError error={error} title="未能读取流水及回执" />
      ) : !result ? (
        <p>正在核对流水…</p>
      ) : (
        <>
          {result.originalReleaseReceipts?.map(receipt => <OriginalRelease key={receipt.eventId} receipt={receipt} />)}
          {result.standaloneReleaseReceipts?.map(receipt => <PostedRelease key={receipt.eventId} receipt={receipt} />)}
          {result.receipts.map((r) => (
            <p role="status" key={r.operation}>
              已核销 {formatMinor(r.amountMinor, "CNY")} 至原单，流水 {r.reference}，回执 {r.operation}。{r.singleAdmin && `管理员单人办理（${r.username}）。`}
            </p>
          ))}
          {!result.items.length ? (
            <p>本单没有已全额冲销且仍占用流水的收款分配。</p>
          ) : (
            <>
              <div className="table-region">
                <table className="data-table compact-table">
                  <caption>已冲销、尚未释放的分配</caption>
                  <thead>
                    <tr>
                      <th>企微流水号</th>
                      <th>占用金额</th>
                      <th>原登记编号</th>
                      <th>冲销编号</th>
                      {admin && <th>流水余额</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {result.items.map((i, index) => (
                      <tr key={i.allocationId}>
                        <td>{i.reference}</td>
                        <td>{formatMinor(i.amountMinor, "CNY")}</td>
                        <td>{i.originalFactId}</td>
                        <td>{i.reversalFactId}</td>
                        {admin && <td data-copilot-scope data-copilot-group={`第 ${index + 1} 笔占用`}><ReleaseImpact propertyId={propertyId} orderId={orderId} item={i} blocked={busy || blocked}
                          refresh={() => { setRevision(n => n + 1); setPreview(undefined); onCommitted(); }} /></td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {Array.from(new Map(result.items.map((i) => [i.billId, i.reference]))).map(([id, reference]) => (
                <BillReview
                  key={id}
                  propertyId={propertyId}
                  orderId={orderId}
                  billId={id}
                  reference={reference}
                  blocked={busy || blocked}
                  previewId={actionError?.billId === id || (preview?.billId === id && preview.data.ticket) ? previewId : undefined}
                  onPreview={() => void act(id)}
                />
              ))}
            </>
          )}
          {preview?.data.ticket && (
            <section id={previewId} data-copilot-scope="active" aria-label="原单核销预览">
              <p>
                {preview.data.reason}。将释放 {preview.data.shares} 笔占用，将
                {formatMinor(preview.data.amountMinor, "CNY")} 核销回当前订单。当前欠款{" "}
                {formatMinor(preview.data.dueMinor, "CNY")}，预计核销后为零。
              </p>
              <button
                type="button"
                className="button button-primary"
                data-copilot-human disabled={busy || blocked}
                onClick={() => void act(preview.billId, true)}
              >
                确认核销回原单
              </button>
              <button type="button" className="button button-secondary" onClick={() => setPreview(undefined)}>
                取消
              </button>
            </section>
          )}
        </>
      )}
      {actionError ? <div id={previewId} data-copilot-scope><InlineError error={actionError.error} title="未取得核销回执，请核对原单记录" /></div> : null}
    </details>
  );
}
