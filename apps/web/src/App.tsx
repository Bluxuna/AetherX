import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  formatBaseUnits, goalSchema, jobSummarySchema, jobViewSchema, metadataSchema,
  policySchema, policyTermsSchema
} from "@aetherx/protocol/dashboard";
import type { DashboardMetadata, JobSummaryView, JobView, PolicyTerms, PolicyView, ProgressEvent } from "@aetherx/protocol/dashboard";
import { api, ApiError, forgetCsrf, hasCsrf, mergeEvents, openProgress, rememberCsrf } from "./client.js";
import { GuidedStory } from "./GuidedStory.js";
import { tokenAmount } from "./story.js";
import { taskFromHash, taskLink } from "./TransactionLink.js";

function message(error: unknown): string {
  if (error instanceof ApiError) return error.code.replace(/[-_]/g, " ");
  if (error instanceof Error && error.name === "ZodError") return "Invalid fields. Check amounts, identifiers, allowlists and dates.";
  return "Request failed. No payment is retried automatically. Try refreshing.";
}

function list<T>(value: unknown, parse: (input: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Error("Invalid list response");
  return value.map(parse);
}

const id = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const defaultTerms = (): PolicyTerms => ({
  mint: "", allowedProviderIds: [], allowedServiceIds: ["product-content"], totalBudget: "10000000",
  perJobCap: "5000000", feeAllowanceLamports: "50000000",
  validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: new Date(Date.now() + 86_400_000).toISOString()
});

function PolicyEditor({ metadata, policies, selected, select, save, revoke, busy, job }: {
  metadata: DashboardMetadata; policies: PolicyView[]; selected: string; select: (value: string) => void;
  save: (policyId: string, terms: PolicyTerms, revision?: number) => Promise<void>;
  revoke: (policy: PolicyView) => Promise<void>; busy: boolean; job: JobView | null;
}) {
  const policy = policies.find((item) => item.policyId === selected);
  const [terms, setTerms] = useState<PolicyTerms>(defaultTerms);
  const [error, setError] = useState("");
  const policyVersion = policy ? `${policy.policyId}:${policy.revision}` : "new";
  useEffect(() => {
    setTerms(policy ? { ...policy.terms } : { ...defaultTerms(), mint: metadata.providers[0]?.mint ?? "" });
    setError("");
  }, [policyVersion, metadata]); // The server owns the revision; counters do not reset form edits.
  function change<K extends keyof PolicyTerms>(key: K, value: PolicyTerms[K]): void { setTerms((previous) => ({ ...previous, [key]: value })); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError("");
    try { await save(policy?.policyId ?? id("policy"), policyTermsSchema.parse(terms), policy?.revision); }
    catch (failure) { setError(message(failure)); }
  }
  return <section aria-labelledby="policy-title">
    <h2 id="policy-title">Your spending limit</h2>
    <label htmlFor="policy-choice">Choose a spending limit</label><select id="policy-choice" value={selected} onChange={(event) => select(event.target.value)}>
      <option value="">Create a new spending limit</option>
      {policies.map((item, index) => <option key={item.policyId} value={item.policyId}>
        {item.policyId === "fixture-policy" && metadata.executionMode === "offline" ? "Demo spending limit" : `Saved limit ${index + 1}`}{item.revokedAt ? " · stopped" : ""}
      </option>)}
    </select>
    {policy && <Budget policy={policy} job={job} />}
    <details className="policy-settings" open={selected === "" ? true : undefined}>
    <summary>{policy ? "Change spending settings" : "Set your spending limit"}</summary>
    <form onSubmit={(event) => { void submit(event); }}>
      <fieldset disabled={busy || policy?.revokedAt !== null && policy?.revokedAt !== undefined}>
        <legend>Explicit user settings · Devnet only</legend>
        <label htmlFor="policy-mint">Test-token mint</label><select id="policy-mint" value={terms.mint} onChange={(event) => change("mint", event.target.value)} required>
          <option value="">Choose a configured test mint</option>
          {[...new Set(metadata.providers.map((provider) => provider.mint))].map((mint) => <option value={mint} key={mint}>{mint}</option>)}
        </select>
        <div className="fields">
          {(["totalBudget", "perJobCap", "feeAllowanceLamports"] as const).map((key) => <label key={key}>
            {key === "totalBudget" ? "Total budget (token base units)" : key === "perJobCap" ? "Per-job cap (token base units)" : "SOL fee allowance (lamports)"}
            <input inputMode="numeric" pattern="0|[1-9][0-9]{0,19}" value={terms[key]} onChange={(event) => change(key, event.target.value)} required />
          </label>)}
        </div>
        <fieldset><legend>Allowed providers</legend>
          {metadata.providers.map((provider) => <label className="check" key={provider.providerId}>
            <input type="checkbox" checked={terms.allowedProviderIds.includes(provider.providerId)} onChange={(event) =>
              change("allowedProviderIds", event.target.checked ? [...terms.allowedProviderIds, provider.providerId] :
                terms.allowedProviderIds.filter((providerId) => providerId !== provider.providerId))} />{provider.providerId}
          </label>)}
        </fieldset>
        <label className="check"><input type="checkbox" checked={terms.allowedServiceIds.includes("product-content")} onChange={(event) =>
          change("allowedServiceIds", event.target.checked ? ["product-content"] : [])} />Allow bilingual product content</label>
        <label>Valid from (UTC)<input value={terms.validFrom} onChange={(event) => change("validFrom", event.target.value)} required /></label>
        <label>Expiry (UTC)<input value={terms.validUntil} onChange={(event) => change("validUntil", event.target.value)} required /></label>
        <p className="muted">Enter ISO UTC dates, for example 2026-12-07T12:00:00Z. Amounts are exact integer base units, not dollars.</p>
        {error && <p role="alert">{error}</p>}
        <button type="submit">{policy ? "Save policy changes" : "Save new policy"}</button>
      </fieldset>
    </form>
    </details>
    {policy && !policy.revokedAt && <button className="danger" disabled={busy} onClick={() => {
      if (window.confirm("Revoke this policy permanently? This blocks future signing authorizations, but cannot reverse an existing authorization or payment.")) void revoke(policy);
    }}>Stop future spending</button>}
  </section>;
}

function Budget({ policy, job }: { policy: PolicyView; job: JobView | null }) {
  const available = BigInt(policy.terms.totalBudget) - BigInt(policy.reservedAmount) - BigInt(policy.spentAmount);
  const payment = job?.agreement?.payment ?? job?.offers.find(({ offer }) => offer.payment.mint === policy.terms.mint)?.offer.payment;
  const decimals = payment?.mint === policy.terms.mint ? payment.decimals : undefined;
  return <div aria-label="Budget accounting">
    <dl className="budget-counters">
      <div><dt>Available</dt><dd>{tokenAmount(available.toString(), decimals)}</dd></div>
      <div><dt>On hold</dt><dd>{tokenAmount(policy.reservedAmount, decimals)}</dd></div>
      <div><dt>Used</dt><dd>{tokenAmount(policy.spentAmount, decimals)}</dd></div>
    </dl>
    <p className="cap-summary">Maximum per task: <strong>{tokenAmount(policy.terms.perJobCap, decimals)}</strong></p>
    <p className="muted fee-summary">Network fees: {formatBaseUnits(policy.feeSpentLamports, 9)} SOL, tracked separately.</p>
    {policy.revokedAt && <p className="muted">Future spending stopped permanently. Payments already authorized cannot be recalled.</p>}
    <details className="accounting-details"><summary>Budget details</summary>
      <p>Available: {available.toString()} · reserved: {policy.reservedAmount} · spent: {policy.spentAmount} token base units.</p>
      <p>SOL network fees are separate: {formatBaseUnits(policy.feeSpentLamports, 9)} / {formatBaseUnits(policy.terms.feeAllowanceLamports, 9)} SOL.</p>
      <p>Permission revision {policy.revision}. Revocation stops future signing authorizations; it cannot recall an existing authorization.</p>
    </details>
  </div>;
}

function GoalForm({ policyId, busy, submit, simulated }: {
  policyId: string; busy: boolean; simulated: boolean;
  submit: (goal: { jobId: string; policyId: string; productId: string; brief: string }) => Promise<void>;
}) {
  const [brief, setBrief] = useState("");
  const [productId, setProductId] = useState("ceramic-mug");
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const pendingId = useRef(id("job"));
  return <section aria-labelledby="goal-title">
    <h2 id="goal-title">What do you need?</h2>
    <p className="muted">Describe your product. Get content in Georgian and English.</p>
    <form onSubmit={(event) => {
      event.preventDefault(); setError("");
      void (async () => {
        try {
          if (!consent) throw new Error("Explicit permission required");
          await submit(goalSchema.parse({ jobId: pendingId.current, policyId, productId, brief }));
          pendingId.current = id("job"); setBrief(""); setConsent(false);
        } catch (failure) { setError(message(failure)); }
      })();
    }}>
      <label>Describe your product<textarea value={brief} onChange={(event) => setBrief(event.target.value)} maxLength={8000} required rows={4} placeholder="A handmade blue ceramic mug, 300 ml, dishwasher-safe…" /></label>
      {simulated && <div className="demo-examples" aria-label="Simulated demo examples">
        <span>Try a demo:</span>
        <button type="button" className="secondary" onClick={() => { setBrief("Blue handmade ceramic mug, 300 ml"); setConsent(false); }}>Happy path</button>
        <button type="button" className="secondary" onClick={() => { setBrief("changed-price blue mug"); setConsent(false); }}>Price changes</button>
        <button type="button" className="secondary" onClick={() => { setBrief("unknown-payment blue mug"); setConsent(false); }}>Payment uncertain</button>
      </div>}
      <details className="product-details"><summary>Product details</summary>
        <label>Product identifier<input value={productId} onChange={(event) => setProductId(event.target.value)} required maxLength={64} /></label>
      </details>
      <label className="check"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} required />I allow this task within my selected spending limit.</label>
      {error && <p role="alert">{error}</p>}
      <button className="start-task" disabled={busy || !policyId || !consent}>{busy ? "Saving your request…" : "Start my task"}</button>
      {!policyId && <p>Choose a spending limit first.</p>}
    </form>
  </section>;
}

export function App() {
  const [user, setUser] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [credential, setCredential] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [metadata, setMetadata] = useState<DashboardMetadata | null>(null);
  const [policies, setPolicies] = useState<PolicyView[]>([]);
  const [jobs, setJobs] = useState<JobSummaryView[]>([]);
  const [selectedPolicy, setSelectedPolicy] = useState("");
  const [selectedJob, setSelectedJob] = useState(() => taskFromHash(window.location.hash));
  const [job, setJob] = useState<JobView | null>(null);
  const [events, setEvents] = useState<ProgressEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const selectedDemoPolicy = useRef(false);
  useEffect(() => {
    const changed = () => setSelectedJob(taskFromHash(window.location.hash));
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    if (selectedJob) window.history.replaceState(null, "", taskLink(selectedJob));
  }, [selectedJob]);
  const expired = useCallback(() => {
    forgetCsrf(); setUser(null); setMetadata(null); setPolicies([]); setJobs([]);
    setJob(null); setSelectedJob(""); setEvents([]); setSelectedPolicy("");
    selectedDemoPolicy.current = false;
    setError("Session ended. Sign in again.");
  }, []);
  const report = useCallback((failure: unknown) => {
    if (failure instanceof ApiError && failure.status === 401) expired();
    else setError(message(failure));
  }, [expired]);
  const refresh = useCallback(async () => {
    const [rawMetadata, rawPolicies, rawJobs] = await Promise.all([api("/dashboard"), api("/policies"), api("/jobs")]);
    const next = metadataSchema.parse(rawMetadata);
    setMetadata((previous) => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    const loadedPolicies = list(rawPolicies, (value) => policySchema.parse(value));
    setPolicies(loadedPolicies);
    // The synthetic preset is visible before explicit per-task consent. Never
    // auto-select or create a live spending authorization.
    if (!selectedDemoPolicy.current && next.executionMode === "offline") {
      selectedDemoPolicy.current = true;
      if (loadedPolicies.some((policy) => policy.policyId === "fixture-policy" && !policy.revokedAt)) setSelectedPolicy("fixture-policy");
    }
    setJobs(list(rawJobs, (value) => jobSummarySchema.parse(value)));
  }, []);
  useEffect(() => {
    let active = true;
    void api("/auth/session").then((body) => {
      if (active && hasCsrf() && body && typeof body === "object" && "userId" in body && typeof body.userId === "string") setUser(body.userId);
    }).catch((failure: unknown) => {
      if (active && !(failure instanceof ApiError && failure.status === 401)) report(failure);
    }).finally(() => { if (active) setRestoring(false); });
    return () => { active = false; };
  }, [report]);
  useEffect(() => { if (user) void refresh().catch(report); }, [user, refresh, report]);
  useEffect(() => {
    setJob(null); setEvents([]); setConnected(false);
    if (!user || !selectedJob) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const detail = jobViewSchema.parse(await api(`/jobs/${selectedJob}`));
      if (active) setJob(detail);
    };
    void load().catch(report);
    const stop = openProgress(selectedJob, (event) => {
      if (!active) return;
      setEvents((previous) => mergeEvents(previous, event));
      if (timer === undefined) timer = setTimeout(() => {
        timer = undefined; void Promise.all([load(), refresh()]).catch(report);
      }, 100);
    }, setConnected, expired);
    return () => { active = false; stop(); clearTimeout(timer); };
  }, [user, selectedJob, refresh, report, expired]);
  async function perform(action: () => Promise<void>): Promise<void> {
    setBusy(true); setError("");
    try { await action(); await refresh(); }
    catch (failure) { report(failure); throw failure; }
    finally { setBusy(false); }
  }
  async function action(path: string, body: unknown): Promise<void> {
    try {
      await perform(async () => {
        const result = await api(path, { method: "POST", body });
        if (result && typeof result === "object" && "newJobId" in result && typeof result.newJobId === "string") setSelectedJob(result.newJobId);
        else if (selectedJob) setJob(jobViewSchema.parse(await api(`/jobs/${selectedJob}`)));
      });
    } catch { /* The public error is already displayed by perform. */ }
  }
  return <main>
    <header><div><p className="eyebrow">AetherX · your personal assistant</p><h1>One request. Two specialists.</h1></div>
      <strong className="badge">Devnet · test tokens only</strong>
      {user && <button disabled={busy} onClick={() => {
        void perform(async () => { await api("/auth/logout", { method: "POST", body: {} }); expired(); setError(""); }).catch(() => {});
      }}>Sign out</button>}
    </header>
    <p className="page-intro">Your assistant handles the coordination. You stay in control of spending.</p>
    {error && <p className="error" role="alert">{error}</p>}
    {restoring ? <p role="status">Restoring session…</p> : !user ? <section aria-labelledby="signin-title">
      <h2 id="signin-title">Sign in</h2>
      <form onSubmit={(event) => {
        event.preventDefault(); setBusy(true); setError("");
        const supplied = credential; setCredential("");
        void api("/auth/login", { method: "POST", body: { credential: supplied } }).then((result) => {
          if (!result || typeof result !== "object" || !("csrfToken" in result) || !("userId" in result) ||
            typeof result.csrfToken !== "string" || typeof result.userId !== "string") throw new Error("Invalid login response");
          rememberCsrf(result.csrfToken); setUser(result.userId);
        }).catch(report).finally(() => setBusy(false));
      }}>
        <label>Demo access credential<input type="password" autoComplete="current-password" value={credential} onChange={(event) => setCredential(event.target.value)} required /></label>
        <button disabled={busy}>Sign in</button>
      </form>
    </section> : !metadata ? <section><p role="status">Loading dashboard…</p><button onClick={() => void refresh().catch(report)}>Retry dashboard load</button></section> :
      <>
        {!metadata.coordinatorAvailable && <p className="notice">S4 coordinator is not connected. Submitted jobs persist in the queue but do not execute.</p>}
        <div className="layout"><div className="task-sidebar">
          <GoalForm policyId={selectedPolicy} busy={busy} simulated={metadata.executionMode === "offline"} submit={(goal) => perform(async () => {
            await api("/jobs", { method: "POST", body: goal }); setSelectedJob(goal.jobId);
          })} />
          <PolicyEditor metadata={metadata} policies={policies} selected={selectedPolicy} select={setSelectedPolicy} busy={busy} job={job}
            save={(policyId, terms, revision) => perform(async () => {
              await api(revision === undefined ? "/policies" : `/policies/${policyId}`, {
                method: revision === undefined ? "POST" : "PUT",
                body: revision === undefined ? { policyId, terms } : { expectedRevision: revision, terms }
              }); setSelectedPolicy(policyId);
            })}
            revoke={(policy) => action(`/policies/${policy.policyId}/revoke`, {})} />
          <section className="task-history"><details><summary>Your recent tasks ({jobs.length})</summary>
            {jobs.length === 0 && <p>No tasks yet.</p>}
             <nav aria-label="Your tasks">{jobs.map((item, index) => <a className="secondary" href={taskLink(item.id)} key={item.id} aria-current={selectedJob === item.id ? "true" : undefined}
               onClick={() => setSelectedJob(item.id)}>Task {jobs.length - index} · {item.state === "REQUESTED" ? "Saved" : item.state === "CANCELED" ? "Canceled" : "View activity"}</a>)}</nav>
          </details>
            <button className="secondary" onClick={() => void refresh().catch(report)}>Refresh activity</button>
          </section>
        </div><div className="story-column">{selectedJob && !job ? <section><p role="status">Loading your task…</p></section> :
          <GuidedStory key={job?.id ?? "empty"} job={job} metadata={metadata} events={events} connected={connected}
            busy={busy} action={action} policyId={selectedPolicy} />}</div></div>
        <footer className="safety-footer"><details><summary>Safety and limitations</summary>
          <p>No real funds or real USDC. Simulation never proves a real payment.</p>
          <p>Spending limits are backend-enforced, not trustless custody or a production-safety guarantee.</p>
          <p>Stopping permission blocks future authorizations; it cannot undo an authorization already granted.</p>
        </details></footer>
      </>}
  </main>;
}
