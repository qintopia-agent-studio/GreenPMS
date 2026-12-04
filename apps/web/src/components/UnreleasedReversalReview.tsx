import { useEffect, useState } from "react";
import { api } from "../api";
import { formatMinor, InlineError } from "../uiBasic";

type Result = Awaited<ReturnType<typeof api.unreleasedReversals>>;

export function UnreleasedReversalReview({ propertyId, orderId }: { propertyId: string; orderId: string }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState<unknown>();
  const [downloadError, setDownloadError] = useState<unknown>();
  async function downloadCase(billId: string) {
    setDownloadError(undefined);
    try {
      const data = await api.reversedAllocationCase(propertyId, orderId, billId);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = `reconciliation-${billId}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (cause) {
      setDownloadError(cause);
    }
  }
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setResult(undefined);
    setDownloadError(undefined);
    setError(undefined);
    void api.unreleasedReversals(propertyId, orderId, controller.signal).then(value => {
      if (!controller.signal.aborted) setResult(value);
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause);
    });
    return () => controller.abort();
  }, [open, propertyId, orderId]);

  return <details className="detail-disclosure" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>核对已冲销的企微收款占用</summary>
    {error ? <InlineError error={error} title="未能读取流水占用" /> :
      !result ? <p>正在核对流水占用…</p> :
      !result.items.length ? <p>本单没有已全额冲销且仍占用流水的收款分配。</p> :
      <div className="table-region"><table className="data-table compact-table">
        <caption>已冲销、尚未释放的分配</caption>
        <thead><tr><th>企微流水号</th><th>占用金额</th><th>原登记编号</th><th>冲销编号</th></tr></thead>
        <tbody>{result.items.map(item => <tr key={item.allocationId}>
          <td>{item.reference}</td><td>{formatMinor(item.amountMinor, "CNY")}</td>
          <td>{item.originalFactId}</td><td>{item.reversalFactId}</td>
        </tr>)}</tbody>
      </table>
        {Array.from(new Set(result.items.map(item => item.billId))).map(billId => {
          const reference = result.items.find(item => item.billId === billId)!.reference;
          return <p key={billId}><button type="button" className="button button-secondary" onClick={() => void downloadCase(billId)}>导出流水 {reference} 的核销工单资料</button></p>;
        })}
        {downloadError ? <InlineError error={downloadError} title="未能导出更正工单" /> : null}
      </div>}
  </details>;
}
