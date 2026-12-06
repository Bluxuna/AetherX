import { useEffect, useRef, useState } from "react";
import { formatBaseUnits } from "@aetherx/protocol/dashboard";
import { AgentRecords } from "./AgentRecords.js";
import { TransactionLink } from "./TransactionLink.js";
import type { DashboardMetadata, JobView, ProgressEvent } from "@aetherx/protocol/dashboard";
import { currentStatus, hasFinalReceipt, hasValidatedResult, latestRecordedStep, needsHumanReview, recordedSteps, selectionReason, stepSentence, STORY_STEPS, tokenAmount } from "./story.js";

export function AgentIcon({ kind }: { kind: "you" | "assistant" | "specialist" | "check" | "payment" }) {
  return <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    {kind === "you" ? <><circle cx="24" cy="15" r="7" /><path d="M10 40v-5a14 14 0 0 1 28 0v5" /></> :
      kind === "check" ? <><path d="M24 5 40 12v12c0 10-16 19-16 19S8 34 8 24V12Z" /><path d="m16 24 6 6 11-13" /></> :
        kind === "payment" ? <><rect x="6" y="10" width="36" height="28" rx="6" /><path d="M6 19h36M12 30h9" /><circle cx="32" cy="30" r="3" /></> :
          <><rect x="9" y="14" width="30" height="25" rx="9" /><path d="M24 14V7M5 24h4m30 0h4" /><circle cx="24" cy="5" r="2" />
            <circle cx="18" cy="24" r="1.5" fill="currentColor" /><circle cx="30" cy="24" r="1.5" fill="currentColor" />
            <path d={kind === "specialist" ? "m19 31 3 3 7-6" : "M18 31h12"} /></>}
  </svg>;
}

function offerFor(job: JobView, providerId: string) {
  return job.offers.find(({ offer }) => offer.providerId === providerId &&
    offer.offerVersion === job.agreement?.offerVersion && offer.offerId === job.agreement?.offerId) ??
    [...job.offers].filter(({ offer }) => offer.providerId === providerId).sort((a, b) => b.offer.offerVersion - a.offer.offerVersion)[0];
}

function AgentBoard({ job, metadata, step, playing }: { job: JobView | null; metadata: DashboardMetadata; step: number; playing: boolean }) {
  const providers = [...new Set([
    ...metadata.providers.map((provider) => provider.providerId), ...(job?.offers.map(({ offer }) => offer.providerId) ?? [])
  ])].slice(0, 2);
  return <div className={`agent-board ${playing ? "story-playing" : ""}`} aria-label="Your assistant communicates with two specialists">
    <svg className="agent-connections" viewBox="0 0 800 260" preserveAspectRatio="none" aria-hidden="true">
      <path className={`flow-line ${job ? "recorded" : ""}`} d="M130 130H400" />
      {providers.map((providerId, index) => {
        const y = index === 0 ? 65 : 195;
        const reply = job ? offerFor(job, providerId) : null;
        const selected = job?.agreement?.providerId === providerId;
        const active = job !== null && (step === 1 || step === 2 && !!reply || step >= 3 && selected);
        const path = step === 2 || step === 4 ? `M665 ${y}Q490 ${y} 400 130` : `M400 130Q490 ${y} 665 ${y}`;
        return <g key={providerId}>
          <path className={`flow-line ${active ? "recorded" : ""} ${selected ? "chosen" : ""}`} d={`M400 130Q490 ${y} 665 ${y}`} />
          {playing && active && <circle className="message-packet" r="5" fill={selected ? "#9fe9d5" : "#b7acff"}>
            <animateMotion path={path} dur="1.4s" repeatCount="indefinite" />
          </circle>}
        </g>;
      })}
    </svg>
    <div className={`agent-card you-card ${job ? "recorded-card" : ""}`}>
      <span className="avatar you"><AgentIcon kind="you" /></span><strong>You</strong><small>You set the goal and limits</small>
    </div>
    <div className={`agent-card assistant-card ${job ? "recorded-card" : ""}`}>
      <span className="avatar assistant"><AgentIcon kind="assistant" /></span><strong>Your assistant</strong><small>Asks, compares, coordinates</small>
    </div>
    <div className="specialist-list">
      {providers.map((providerId, index) => {
        const recorded = job ? offerFor(job, providerId) : null;
        const chosen = job?.agreement?.providerId === providerId && step >= 3;
        return <div className={`agent-card specialist-card ${chosen ? "selected-agent" : ""}`} key={providerId} data-testid={`agent-${providerId}`}>
          <span className="avatar specialist"><AgentIcon kind="specialist" /></span>
          <strong>Specialist {index === 0 ? "A" : "B"}</strong>
          <small>{chosen ? "Selected" : step >= 3 && job?.agreement ? "Not selected" : recorded && step >= 2 ? "Offer received" : "Content service agent"}</small>
          {recorded && step >= 2 && <b>{tokenAmount(recorded.offer.payment.amount, recorded.offer.payment.decimals)}</b>}
        </div>;
      })}
    </div>
  </div>;
}

function ChangedTerms({ job, busy, policyId, action, ready }: {
  job: JobView; busy: boolean; policyId: string; ready: boolean;
  action: (path: string, body: unknown) => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const approvalId = useRef(`approved-job-${crypto.randomUUID()}`);
  const [dismissed, setDismissed] = useState(false);
  const [requested, setRequested] = useState(false);
  const waiting = needsHumanReview(job);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (waiting && (ready || requested) && !dismissed && !element.open) element.showModal();
    if ((!waiting || dismissed) && element.open) element.close();
  }, [waiting, ready, requested, dismissed]);
  if (!job.proposal || !waiting) return null;
  const proposal = job.proposal.offer;
  const original = job.agreement;
  const comparisons: Array<[string, string | number | undefined, string | number]> = [
    ["Price (base units)", original?.payment.amount, proposal.payment.amount],
    ["Provider", original?.providerId, proposal.providerId],
    ["Recipient owner", original?.payment.recipientOwner, proposal.payment.recipientOwner],
    ["Recipient token account", original?.payment.recipientTokenAccount, proposal.payment.recipientTokenAccount],
    ["Mint", original?.payment.mint, proposal.payment.mint],
    ["Decimals", original?.payment.decimals, proposal.payment.decimals],
    ["Payer", original?.payment.payer, proposal.payment.payer],
    ["Source token account", original?.payment.sourceTokenAccount, proposal.payment.sourceTokenAccount],
    ["Delivery deadline", original?.deliveryDeadline, proposal.deliveryDeadline],
    ["Payment expiry", original?.payment.paymentExpiry, proposal.payment.paymentExpiry],
    ["Offer version", original?.offerVersion, proposal.offerVersion]
  ];
  return <>
    <div className="change-banner"><span>The terms changed. You decide what happens next.</span>
      <button className="secondary" onClick={() => { setDismissed(false); setRequested(true); }}>Review change</button>
    </div>
    <dialog ref={dialog} className="change-dialog" aria-labelledby="change-title" onCancel={() => setDismissed(true)}>
      <button className="dialog-close secondary" aria-label="Close change review" onClick={() => setDismissed(true)}>×</button>
      <p className="eyebrow">Your decision</p><h2 id="change-title">The terms changed. Do you approve?</h2>
      <p>{job.proposal.reason}</p>
      <div className="price-comparison">
        <div><small>Original price</small><strong>{original ? tokenAmount(original.payment.amount, original.payment.decimals) : "Not accepted"}</strong></div>
        <div><small>Proposed price</small><strong>{tokenAmount(proposal.payment.amount, proposal.payment.decimals)}</strong></div>
      </div>
      <dl className="term-changes">{comparisons.filter(([, before, after]) => before !== after).map(([label, before, after]) =>
        <div key={label}><dt>{label}</dt><dd><span>{before ?? "Not accepted"}</span><strong>{after}</strong></dd></div>)}</dl>
      <details><summary>All proposed terms</summary>
        <dl><dt>Provider</dt><dd>{proposal.providerId}</dd><dt>Mint / decimals</dt><dd>{proposal.payment.mint} / {proposal.payment.decimals}</dd>
          <dt>Exact price (base units)</dt><dd>{proposal.payment.amount}</dd><dt>Payer / source</dt><dd>{proposal.payment.payer} / {proposal.payment.sourceTokenAccount}</dd>
          <dt>Recipient owner / account</dt><dd>{proposal.payment.recipientOwner} / {proposal.payment.recipientTokenAccount}</dd>
          <dt>Delivery / payment expiry</dt><dd>{proposal.deliveryDeadline} / {proposal.payment.paymentExpiry}</dd>
          <dt>Result contract</dt><dd>{proposal.outputSchemaVersion} · {proposal.acceptanceRules}</dd>
          <dt>Offer version</dt><dd>{proposal.offerId} · {proposal.offerVersion}</dd></dl>
      </details>
      <p className="muted">Devnet test tokens only. Approval creates a new task; the original agreement stays unchanged.</p>
      {job.blockReason && <p role="alert">{job.blockReason}</p>}
      <p className="muted">The selected spending policy is checked again. An untrusted recipient cannot be approved.</p>
      <div className="dialog-actions">
        <button disabled={busy || !job.approvalAllowed || !policyId} onClick={() => {
          if (window.confirm("Approve these exact proposed terms under the selected policy? A distinct task is created; the original agreement stays unchanged.")) {
            void action(`/jobs/${job.id}/approval`, { expectedRevision: job.revision, policyId, newJobId: approvalId.current, offerHash: job.proposal!.hash });
          }
        }}>Approve changes</button>
        <button className="danger" disabled={busy || job.signingAuthorized} onClick={() =>
          void action(`/jobs/${job.id}/cancel`, { expectedRevision: job.revision })}>Decline changes</button>
      </div>
    </dialog>
  </>;
}

export function GuidedStory({ job, metadata, events, connected, busy, policyId, action }: {
  job: JobView | null; metadata: DashboardMetadata; events: ProgressEvent[]; connected: boolean; busy: boolean;
  policyId: string; action: (path: string, body: unknown) => Promise<void>;
}) {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(!reducedMotion);
  const steps = job ? recordedSteps(job, events) : [true, false, false, false, false, false];
  const latest = latestRecordedStep(steps);
  const stepKey = steps.join(",");
  useEffect(() => {
    if (!job || !playing || step >= latest) return;
    const next = steps.findIndex((recorded, index) => recorded && index > step);
    const timer = setTimeout(() => setStep(next), 1800);
    return () => clearTimeout(timer);
  }, [job?.id, stepKey, step, latest, playing]);
  useEffect(() => {
    if (job && needsHumanReview(job) && step >= 3) setPlaying(false);
  }, [job?.proposal?.hash, step]);
  const simulated = metadata.executionMode === "offline";
  const status = job ? currentStatus(job, simulated) : null;
  const selectedIndex = metadata.providers.findIndex((provider) => provider.providerId === job?.agreement?.providerId);
  const specialist = selectedIndex === 0 ? "Specialist A" : selectedIndex === 1 ? "Specialist B" : "the accepted specialist";
  const reason = selectionReason(events);
  const currentStep = Math.min(step, latest);

  return <section className="guided-story" aria-labelledby="story-title" data-testid="guided-job" data-job-id={job?.id ?? ""}>
    <div className="story-heading"><div><p className="eyebrow">See what happens</p><h2 id="story-title">Watch your assistant work</h2></div>
      {status && <span className={`state-pill ${status.tone}`} data-testid="current-status">{status.label}</span>}
    </div>
    {simulated && <p className="simulation-label">Simulated demo — no live agents, AI calls or payments.</p>}
    {job ? <p className="recorded-label" data-testid="playback-label">Recorded activity · {currentStep < latest ? "replaying saved steps" : "showing the latest saved step"}</p> :
      <p className="story-intro">Give your assistant one request. It asks two specialists, compares their offers, and brings back your content.</p>}
    <AgentBoard job={job} metadata={metadata} step={currentStep} playing={playing && !!job && currentStep < latest && !reducedMotion} />
    <ol className="story-steps" aria-label="How your task works">
      {STORY_STEPS.map((label, index) => <li key={label} className={`${job && steps[index] ? "recorded-step" : ""} ${index === currentStep ? "current-step" : ""}`}>
        <button className="step-button" disabled={!job || !steps[index]} aria-current={index === currentStep ? "step" : undefined}
          onClick={() => { setStep(index); setPlaying(false); }} aria-label={`Step ${index + 1}: ${label}`}>
          <span>{index + 1}</span><strong>{label}</strong>
        </button>
      </li>)}
    </ol>
    {job ? <>
      <div className="story-caption" aria-live="polite"><span className="step-count">Step {currentStep + 1}</span>
        <h3 data-testid="story-sentence">{stepSentence(job, currentStep, specialist)}</h3>
        {currentStep === 0 && <p className="request-preview">{job.brief}</p>}
        {currentStep === 3 && reason && <p className="muted">Selection reason: {reason}</p>}
        {currentStep === 5 && status && <p>{simulated ? "Simulated outcome. " : ""}{status.explanation}</p>}
      </div>
      <div className="playback-controls" aria-label="Recorded story controls">
        <button className="secondary" disabled={latest === 0} onClick={() => {
          if (currentStep >= latest) { setStep(0); setPlaying(true); } else setPlaying(!playing);
        }}>{playing && currentStep < latest ? "Pause story" : "Play story"}</button>
        <button className="secondary" disabled={latest === 0} onClick={() => { setStep(0); setPlaying(!reducedMotion); }}>Replay story</button>
        <button className="secondary" onClick={() => { setStep(latest); setPlaying(false); }}>Show latest</button>
        <small>{connected ? "Updates connected" : "Reconnecting · saved activity stays visible"}</small>
      </div>
      <ChangedTerms job={job} busy={busy} policyId={policyId} action={action} ready={currentStep >= 3} />
      <AgentRecords job={job} metadata={metadata} />
      {currentStep >= 4 && <div className="result-panel" aria-labelledby="result-title">
        <div className="panel-icon"><AgentIcon kind="check" /></div><div><h3 id="result-title">Your content</h3>
          {hasValidatedResult(job) && job.result?.content ? <div className="language-results">
            <article><h4>Georgian</h4><p lang="ka" className="generated">{job.result.content.ka}</p></article>
            <article><h4>English</h4><p lang="en" className="generated">{job.result.content.en}</p></article>
          </div> : <p>{job.result ? "Content did not pass checks. No validated result is displayed." : "No validated content yet."}</p>}
          <p className="muted">Required fields and identities are checked. Factual accuracy and translation quality are not guaranteed.</p>
        </div>
      </div>}
      <div className={`payment-panel ${status?.tone ?? ""}`} aria-labelledby="payment-title">
        <div className="panel-icon"><AgentIcon kind="payment" /></div><div><h3 id="payment-title">Payment</h3>
          <strong>{status?.label}</strong>
          {job.agreement && <p>{tokenAmount(job.agreement.payment.amount, job.agreement.payment.decimals)} · accepted price</p>}
          <p>{status?.explanation}</p>
          {job.reservation && <p>{job.reservation.state === "RESERVED" ? "On hold" : job.reservation.state === "SPENT" ? "Used" : "Released"}: {tokenAmount(job.reservation.amount, job.agreement?.payment.decimals)}</p>}
          {job.signingAuthorized && <p className="muted">Payment is already authorized. Revoking permission cannot undo that authorization.</p>}
          {job.retryAllowed && <button disabled={busy} onClick={() => {
            if (window.confirm("Authorize one new attempt? The backend must first prove all previous attempts cannot execute and recheck current permission.")) {
              void action(`/jobs/${job.id}/retry`, { expectedRevision: job.revision });
            }
          }}>Authorize new attempt after conclusive non-execution</button>}
          {hasFinalReceipt(job) && <p className="receipt-success">{simulated ? "Demo receipt · not a real transaction" : "Finalized receipt verified"}</p>}
          {job.receipts.length === 0 && <p className="muted">No verified receipt yet.</p>}
          {!simulated && job.receipts.map((receipt) => <TransactionLink key={`${receipt.signature}:${receipt.commitment}`}
            signature={receipt.signature} label={`View ${receipt.commitment} receipt on Devnet Explorer`} />)}
          {!job.signingAuthorized && ["REQUESTED", "QUOTING", "OFFER_ACCEPTED", "WORKING", "DELIVERED", "RESULT_VALIDATED", "NEEDS_APPROVAL"].includes(job.state) &&
            <button className="secondary danger-text" disabled={busy} onClick={() => void action(`/jobs/${job.id}/cancel`, { expectedRevision: job.revision })}>Cancel task</button>}
        </div>
      </div>
      <details className="technical-details"><summary>Technical details</summary>
        <p>Task ID: <span data-testid="job-id">{job.id}</span></p><p data-testid="job-state">{job.state}</p>
        <p>Policy: {job.policyId} · recorded revision {job.policyRevision}</p>
        <p className="mono">Agreement hash: {job.agreementHash ?? "Not accepted"}</p>
        {job.agreement && <dl><dt>Provider</dt><dd>{job.agreement.providerId}</dd><dt>Exact price (base units)</dt><dd>{job.agreement.payment.amount}</dd>
          <dt>Mint / decimals</dt><dd>{job.agreement.payment.mint} / {job.agreement.payment.decimals}</dd>
          <dt>Recipient owner</dt><dd>{job.agreement.payment.recipientOwner}</dd><dt>Recipient token account</dt><dd>{job.agreement.payment.recipientTokenAccount}</dd>
          <dt>Delivery deadline</dt><dd>{job.agreement.deliveryDeadline}</dd><dt>Payment expiry</dt><dd>{job.agreement.payment.paymentExpiry}</dd>
          <dt>Result contract</dt><dd>{job.agreement.outputSchemaVersion} · {job.agreement.acceptanceRules}</dd>
          <dt>Accepted version</dt><dd>{job.agreement.offerId} · {job.agreement.offerVersion}</dd></dl>}
        {metadata.providers.map((provider) => <p className="mono" key={provider.providerId}>{provider.providerId} · identity pin {provider.identityFingerprint}</p>)}
        {job.offers.map(({ offer, hash, reason: eligibilityReason, eligible }) => <p key={hash}>{offer.providerId}: {offer.payment.amount} base units · {eligible ? "eligible" : "blocked"} · {eligibilityReason}</p>)}
        {job.result?.checks.map((check) => <p key={check}>{check}</p>)}
        {job.receipts.map((receipt) => <dl key={`${receipt.signature}:${receipt.commitment}`}>
          <dt>Receipt commitment</dt><dd>{receipt.commitment}</dd><dt>Network</dt><dd>Solana Devnet · test funds</dd>
          <dt>Amount (base units)</dt><dd>{receipt.amount}</dd><dt>Mint</dt><dd>{receipt.mint}</dd>
          <dt>Destination</dt><dd>{receipt.recipientTokenAccount}</dd><dt>Signature</dt><dd>{receipt.signature}</dd>
          <dt>Hash</dt><dd>{receipt.agreementHash}</dd><dt>Slot</dt><dd>{receipt.slot}</dd>
          <dt>Verified at</dt><dd>{receipt.verifiedAt}</dd>
          <dt>SOL fee</dt><dd>{formatBaseUnits(receipt.feeLamports, 9)} SOL ({receipt.feeLamports} lamports)</dd></dl>)}
        <p>{connected ? "Progress stream connected" : "Progress stream reconnecting; displayed events are persisted"}</p>
        <ol className="timeline">{events.map((event) => <li key={event.seq} data-testid={`event-${event.seq}`}>
          <strong>{event.type}</strong><time dateTime={event.createdAt}>{event.createdAt}</time>
          {Object.entries(event.payload).map(([key, value]) => <span key={key}>{key}: {String(value)}</span>)}
        </li>)}</ol>
        <p className="muted">Latest 1000 recorded audit summaries. Complete records stay in PostgreSQL.</p>
      </details>
    </> : <p className="empty-story">Start a task to see the story unfold. No agents have been contacted by this screen.</p>}
  </section>;
}
