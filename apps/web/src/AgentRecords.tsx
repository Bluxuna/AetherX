import type { DashboardMetadata, JobView } from "@aetherx/protocol/dashboard";
import { TransactionLink, taskLink } from "./TransactionLink.js";

export function AgentRecords({ job, metadata }: { job: JobView; metadata: DashboardMetadata }) {
  const simulated = metadata.executionMode === "offline";
  return <section className="agent-records" aria-labelledby="agent-records-title">
    <h3 id="agent-records-title">Agent request and completion transactions</h3>
    <a href={taskLink(job.id)}>Link to this task</a>
    <p className="muted">Requests and results travel through A2A. On-chain hashes bind them to this task; they do not prove quality or payment.</p>
    {job.agentRecords.length === 0 && <p>No request or completion transaction has been recorded for this task.</p>}
    {job.agentRecords.some((view) => view.record.kind === "request") &&
      !job.agentRecords.some((view) => view.record.kind === "response") &&
      <p data-testid="waiting-agent-b">Waiting for Agent B to complete the task and return its answer transaction.</p>}
    {[...job.agentRecords].sort((a, b) => a.record.kind.localeCompare(b.record.kind)).map((view) => {
      const record = view.record;
      const request = job.agentRecords.find((item) => item.record.kind === "request");
      const bound = record.jobId === job.id && record.agreementHash === job.agreementHash &&
        record.inputHash === job.agreement?.inputHash && record.providerId === job.providerId &&
        (record.kind === "request" ? record.agentId === job.agreement?.buyerId :
          record.agentId === job.providerId && request?.state === "FINALIZED" && record.requestSignature === request.signature);
      if (!bound) return <p key={record.kind} role="alert">Record binding is invalid. No transaction link is displayed.</p>;
      const source = record.kind === "request" ? record.agentId : record.providerId;
      const target = record.kind === "request" ? record.providerId : job.agreement?.buyerId;
      return <article key={record.kind} data-testid={`record-${record.kind}`}>
        <h4>{record.kind === "request" ? "Agent A · task request" : "Agent B · automatic answer after completion"}</h4>
        <p>{source} → {target}</p>
        <p className="mono">Signer: {record.signer}</p>
        <strong>{simulated ? "Simulated · " : ""}{view.state.toLowerCase()}</strong>
        {view.state === "UNKNOWN" && <p>Outcome unknown. No replacement transaction is signed automatically.</p>}
        {view.state === "FAILED" && <p>The record transaction failed. This is not a successful completion or payment.</p>}
        {record.kind === "response" && <p className="muted">Provider finished its task. Independent result validation and payment remain separate.</p>}
        {view.signature && !simulated && <TransactionLink signature={view.signature}
          label={`View ${record.kind} transaction on Devnet Explorer`} />}
        {view.signature && simulated && <p className="mono" data-testid={`record-${record.kind}-signature`}>
          Synthetic signature: {view.signature}. No real Explorer link or transaction QR is shown.</p>}
        {record.kind === "response" && view.state === "FINALIZED" && job.result?.accepted && job.result.content &&
          <div data-testid="agent-b-answer">
            <h5>Agent B’s answer</h5>
            <p lang="en" className="agent-answer-text">{job.result.content.en}</p>
            <p lang="ka" className="agent-answer-text">{job.result.content.ka}</p>
            <p className="muted">Validated fields and identity; semantic quality is not guaranteed.</p>
          </div>}
        <details><summary>Record details</summary>
          <dl><dt>Task ID</dt><dd>{record.jobId}</dd><dt>Agreement hash</dt><dd>{record.agreementHash}</dd>
            <dt>Request input hash</dt><dd>{record.inputHash}</dd>
            {record.kind === "response" && <><dt>Result hash (PostgreSQL JSONB SHA-256)</dt><dd>{record.resultHash}</dd>
              <dt>Original request signature</dt><dd>{record.requestSignature}</dd></>}
            <dt>Verified slot</dt><dd>{view.slot ?? "Not verified"}</dd>
            <dt>Record fee (lamports, separate identity allowance)</dt><dd>{view.feeLamports ?? "Not verified"}</dd></dl>
        </details>
      </article>;
    })}
  </section>;
}
