import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { fixtureCredential } from "../../api/tests/dashboard-fixture.js";

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Demo access credential").fill(fixtureCredential);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Your spending limit" })).toBeVisible();
  await page.getByLabel("Choose a spending limit", { exact: true }).selectOption("fixture-policy");
}
async function goal(page: Page, brief: string, showLatest = true) {
  const previousId = await page.getByTestId("guided-job").getAttribute("data-job-id");
  await page.getByLabel("Describe your product").fill(brief);
  await page.getByLabel("I allow this task within my selected spending limit.").check();
  await page.getByRole("button", { name: "Start my task", exact: true }).click();
  await expect(page.getByTestId("guided-job")).toHaveAttribute("data-job-id", /.+/);
  await expect(page.getByTestId("guided-job")).not.toHaveAttribute("data-job-id", previousId ?? "");
  if (showLatest) await page.getByRole("button", { name: "Show latest", exact: true }).click();
}

test("protected access, login, reload and logout", async ({ page, request }) => {
  expect((await request.get("/jobs")).status()).toBe(401);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await signIn(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Your spending limit" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  expect((await page.request.get("/jobs")).status()).toBe(401);
});

test("policy validation rejects excessive cap and backend rejects fractional money", async ({ page }) => {
  await signIn(page);
  await page.getByText("Change spending settings", { exact: true }).click();
  await page.getByLabel("Per-job cap (token base units)").fill("18446744073709551615");
  await page.getByRole("button", { name: "Save policy changes" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Invalid fields" })).toBeVisible();
  const response = await page.evaluate(async () => {
    const csrf = sessionStorage.getItem("aetherx.csrf")!;
    const policies = await (await fetch("/policies")).json() as Array<{ policyId: string; revision: number; terms: Record<string, unknown> }>;
    const policy = policies.find((item) => item.policyId === "fixture-policy")!;
    return (await fetch(`/policies/${policy.policyId}`, { method: "PUT", headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ expectedRevision: policy.revision, terms: { ...policy.terms, perJobCap: "1.5" } }) })).status;
  });
  expect(response).toBe(400);
});

test("allowed purchase shows two offers, persisted timeline, safely rendered result and simulated receipt", async ({ page }) => {
  await signIn(page);
  await goal(page, "Blue handmade ceramic mug");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_FINALIZED");
  await expect(page.getByTestId("agent-provider-a")).toContainText("Selected");
  await expect(page.getByTestId("agent-provider-b")).toContainText("Not selected");
  await page.getByRole("button", { name: "Step 4: Choose a specialist" }).click();
  await expect(page.locator(".story-caption")).toContainText("Cheapest eligible signed offer from configured providers");
  await page.getByRole("button", { name: "Show latest", exact: true }).click();
  await expect(page.locator('.generated[lang="en"]')).toContainText("<img src=x onerror=alert('unsafe')>");
  expect(await page.locator(".generated img, .generated script").count()).toBe(0);
  await expect(page.getByText("Demo receipt · not a real transaction")).toBeVisible();
  expect(await page.getByRole("link", { name: /Explorer/ }).count()).toBe(0);
  await expect(page.getByText("Payment is already authorized.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Budget accounting")).toContainText("2.5 test tokens");
  await expect(page.getByTestId("record-request")).toContainText("Simulated · finalized");
  await expect(page.getByTestId("record-response")).toContainText("Simulated · finalized");
  expect(await page.locator(".transaction-link img").count()).toBe(0);
});

test("task deep link restores persisted records after reload without executing again", async ({ page }) => {
  await signIn(page);
  await goal(page, "Blue mug with a shareable task link");
  const jobId = await page.getByTestId("guided-job").getAttribute("data-job-id");
  await expect(page.getByRole("link", { name: "Link to this task" })).toHaveAttribute("href", `#task=${jobId}`);
  await page.reload();
  await expect(page.getByTestId("guided-job")).toHaveAttribute("data-job-id", jobId!);
  await expect(page.getByTestId("record-response")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#task=${jobId}$`));
});

test("dashboard task automatically receives Agent B's answer and linked transaction in the same preview database", async ({ page }) => {
  await signIn(page);
  let taskPosts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/jobs") taskPosts += 1;
  });
  await goal(page, "A red handmade mug for the automatic dashboard reply");
  const jobId = await page.getByTestId("guided-job").getAttribute("data-job-id");
  await expect(page.getByTestId("waiting-agent-b")).toBeVisible();
  await expect(page.getByTestId("record-request")).toContainText("Agent A");
  await expect(page.getByTestId("agent-b-answer")).toContainText("A red handmade mug");
  await expect(page.getByTestId("record-response")).toContainText("Simulated · finalized");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_FINALIZED");
  const job = await (await page.request.get(`/jobs/${jobId}`)).json() as {
    agentRecords: Array<{ record: { kind: string; requestSignature?: string }; signature: string }>;
  };
  const request = job.agentRecords.find((view) => view.record.kind === "request")!;
  const response = job.agentRecords.find((view) => view.record.kind === "response")!;
  expect(response.record.requestSignature).toBe(request.signature);
  await expect(page.getByTestId("record-response-signature")).toContainText(response.signature);
  expect(await page.getByRole("link", { name: /Explorer/ }).count()).toBe(0);
  await page.reload();
  await expect(page.getByTestId("guided-job")).toHaveAttribute("data-job-id", jobId!);
  await expect(page.getByTestId("agent-b-answer")).toContainText("A red handmade mug");
  expect(taskPosts).toBe(1);
});

test("automatic answer comes from the provider explicitly allowed by the user's new policy", async ({ page }) => {
  await signIn(page);
  await page.getByLabel("Choose a spending limit", { exact: true }).selectOption("");
  await page.getByLabel("provider-b", { exact: true }).check();
  await page.getByRole("button", { name: "Save new policy" }).click();
  await expect(page.getByRole("button", { name: "Stop future spending" })).toBeVisible();
  await goal(page, "A green ceramic mug from the second specialist");
  await expect(page.getByTestId("agent-b-answer")).toContainText("green ceramic mug");
  await expect(page.getByTestId("record-response")).toContainText("provider-b");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_FINALIZED");
  await expect(page.locator(".payment-panel")).toContainText("3 test tokens");
});

test("synthetic live-presentation fixture generates matching Devnet links and local QR images", async ({ page }) => {
  // UI-branch coverage only: intercepted metadata does not make this a live run.
  // All records remain synthetic, and no Explorer request is opened.
  await page.route("**/dashboard", async (route) => {
    const response = await route.fetch();
    const metadata = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...metadata, executionMode: "live" } });
  });
  await signIn(page);
  await goal(page, "Blue mug for transaction link branch coverage");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_FINALIZED");
  const jobId = await page.getByTestId("guided-job").getAttribute("data-job-id");
  const job = await (await page.request.get(`/jobs/${jobId}`)).json() as {
    agentRecords: Array<{ record: { kind: string }; signature: string }>;
    receipts: Array<{ signature: string }>;
  };
  for (const view of job.agentRecords) {
    const panel = page.getByTestId(`record-${view.record.kind}`);
    const url = `https://explorer.solana.com/tx/${view.signature}?cluster=devnet`;
    await expect(panel.getByRole("link", { name: `View ${view.record.kind} transaction on Devnet Explorer`, exact: true })).toHaveAttribute("href", url);
    await panel.getByText("Signature and QR code", { exact: true }).click();
    const image = panel.getByRole("img", { name: `View ${view.record.kind} transaction on Devnet Explorer QR code` });
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/);
    await expect(image.locator("..")).toHaveAttribute("href", url);
  }
  await expect(page.locator(".payment-panel").getByRole("link", { name: "View finalized receipt on Devnet Explorer", exact: true }))
    .toHaveAttribute("href", `https://explorer.solana.com/tx/${job.receipts[0]!.signature}?cluster=devnet`);
});

test("changed price remains blocked until explicit approval creates a distinct job", async ({ page }) => {
  await signIn(page);
  await goal(page, "changed-price blue ceramic mug");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.locator(".price-comparison")).toContainText("2.5 test tokens");
  await expect(page.locator(".price-comparison")).toContainText("4 test tokens");
  const originalId = await page.getByTestId("guided-job").getAttribute("data-job-id");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Approve changes", exact: true }).click();
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_FINALIZED");
  await expect(page.getByTestId("guided-job")).toHaveAttribute("data-job-id", /^approved-job-/);
  const original = await (await page.request.get(`/jobs/${originalId}`)).json() as { state: string; agreement: { payment: { amount: string } } };
  expect(original.state).toBe("CANCELED");
  expect(original.agreement.payment.amount).toBe("2500000");
  await expect(page.locator(".payment-panel")).toContainText("4 test tokens");
});

test("changed recipient cannot be approved outside registry pins", async ({ page }) => {
  await signIn(page);
  await goal(page, "changed-recipient blue mug");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve changes", exact: true })).toBeDisabled();
  await expect(page.getByRole("alert")).toContainText("trusted registry");
  await page.getByRole("button", { name: "Decline changes", exact: true }).click();
  await expect(page.getByTestId("job-state")).toHaveText("CANCELED");
});

test("unknown payments hold reservations and expose no blind retry", async ({ page }) => {
  await signIn(page);
  await goal(page, "unknown-payment blue mug");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_UNKNOWN");
  await expect(page.locator(".payment-panel")).toContainText("Unknown: payment may have executed.");
  await expect(page.locator(".payment-panel")).toContainText("On hold: 2.5 test tokens");
  expect(await page.getByRole("button", { name: /Authorize new attempt/ }).count()).toBe(0);
  await expect(page.getByText("No verified receipt yet.")).toBeVisible();
});

test("fresh attempt needs explicit approval after injected conclusive expiry", async ({ page }) => {
  await signIn(page);
  await goal(page, "expired-payment blue mug");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_UNKNOWN");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Authorize new attempt after conclusive non-execution" }).click();
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_PENDING");
  expect(await page.getByRole("button", { name: /Authorize new attempt/ }).count()).toBe(0);
  await expect(page.locator(".payment-panel")).toContainText("On hold: 2.5 test tokens");
});

test("confirmed and failed outcomes never display a finalized claim", async ({ page }) => {
  await signIn(page);
  await goal(page, "confirmed-payment blue mug");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_CONFIRMED");
  await expect(page.locator(".payment-panel")).toContainText("Finalization is still pending.");
  await expect(page.locator(".payment-panel")).toContainText("On hold: 2.5 test tokens");
  await goal(page, "failed-payment blue mug");
  await expect(page.getByTestId("job-state")).toHaveText("PAYMENT_FAILED");
  await expect(page.getByText("No verified receipt yet.")).toBeVisible();
});

test("SSE reconnect replays a cancellation committed while browser is offline", async ({ page, context }) => {
  await signIn(page);
  await goal(page, "queue-only blue mug");
  await expect(page.getByText("Updates connected", { exact: true })).toBeVisible();
  const jobId = await page.getByTestId("guided-job").getAttribute("data-job-id");
  const csrf = await page.evaluate(() => sessionStorage.getItem("aetherx.csrf")!);
  await context.setOffline(true);
  const response = await page.request.post(`/jobs/${jobId}/cancel`, {
    headers: { origin: new URL(page.url()).origin, "x-csrf-token": csrf }, data: { expectedRevision: 1 }
  });
  expect(response.status()).toBe(200);
  await context.setOffline(false);
  await expect(page.getByTestId("job-state")).toHaveText("CANCELED");
  await page.getByText("Technical details", { exact: true }).click();
  await expect(page.locator(".timeline")).toContainText("CANCELED");
  const sequences = await page.locator(".timeline li").evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid")));
  expect(new Set(sequences).size).toBe(sequences.length);
});

test("revocation is explicit, permanent and explains the signing cutoff", async ({ page }) => {
  await signIn(page);
  await page.getByLabel("Choose a spending limit", { exact: true }).selectOption("");
  await page.getByLabel("provider-a", { exact: true }).check();
  await page.getByRole("button", { name: "Save new policy" }).click();
  await expect(page.getByRole("button", { name: "Stop future spending" })).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Stop future spending" }).click();
  await expect(page.getByText("Future spending stopped permanently.", { exact: false })).toBeVisible();
  await expect(page.getByText("Payments already authorized cannot be recalled.", { exact: false })).toBeVisible();
  await page.getByText("Change spending settings", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Save policy changes" })).toBeDisabled();
});

test("keyboard login and narrow-screen layout remain usable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByLabel("Demo access credential").focus();
  await expect(page.getByLabel("Demo access credential")).toBeFocused();
  await page.keyboard.type(fixtureCredential);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Your spending limit" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
});

test("newcomer view shows agent roles and six steps without technical clutter", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Watch your assistant work" })).toBeVisible();
  await expect(page.getByText("Your assistant", { exact: true })).toBeVisible();
  await expect(page.getByText("Specialist A", { exact: true })).toBeVisible();
  await expect(page.getByText("Specialist B", { exact: true })).toBeVisible();
  await expect(page.getByText("Simulated demo — no live agents, AI calls or payments.", { exact: true })).toBeVisible();
  expect(await page.locator(".story-steps button").count()).toBe(6);
  await expect(page.getByRole("button", { name: "Start my task" })).toBeDisabled();
  await expect(page.locator(".policy-settings")).not.toHaveAttribute("open", "");
});

test("recorded story animates, pauses and replays without executing the task again", async ({ page }) => {
  await signIn(page);
  let mutations = 0;
  page.on("request", (request) => { if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/jobs")) mutations += 1; });
  await goal(page, "Blue handmade mug for the guided story", false);
  await expect(page.getByTestId("current-status")).toHaveText("Demo complete");
  await expect(page.getByTestId("playback-label")).toContainText("Recorded activity");
  await expect(page.getByTestId("story-sentence")).toHaveText("Your assistant started looking for specialist offers.");
  await expect(page.locator(".message-packet").first()).toBeVisible();
  await page.getByRole("button", { name: "Pause story", exact: true }).click();
  await expect(page.getByRole("button", { name: "Play story", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Step 3: Compare offers" }).click();
  await expect(page.getByTestId("agent-provider-a")).toContainText("2.5 test tokens");
  await expect(page.getByTestId("agent-provider-b")).toContainText("3 test tokens");
  await page.getByRole("button", { name: "Replay story", exact: true }).click();
  await page.getByRole("button", { name: "Show latest", exact: true }).click();
  await expect(page.getByText("Demo receipt · not a real transaction", { exact: true })).toBeVisible();
  await expect(page.locator(".technical-details")).toHaveJSProperty("open", false);
  expect(mutations).toBe(1);
  if (process.env["AETHERX_CAPTURE_GUIDE"] === "1") {
    await page.screenshot({ path: "/tmp/opencode/s5-guided-story.png", fullPage: true });
  }
});

test("a queued task cannot replay offers, results or payment that never happened", async ({ page }) => {
  await signIn(page);
  await goal(page, "queue-only guided story", false);
  await expect(page.getByTestId("current-status")).toHaveText("Request saved");
  await expect(page.getByRole("button", { name: "Step 2: Ask specialists" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Step 6: Payment" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Replay story" })).toBeDisabled();
  expect(await page.locator(".message-packet").count()).toBe(0);
});

test("dismissing change review never grants consent and the warning remains visible", async ({ page }) => {
  await signIn(page);
  await goal(page, "changed-price guided review");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.getByTestId("current-status")).toHaveText("Your approval is needed");
  await expect(page.getByTestId("job-state")).toHaveText("OFFER_ACCEPTED");
  await page.getByRole("button", { name: "Review change" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Decline changes" }).click();
  await expect(page.getByTestId("current-status")).toHaveText("Task canceled");
  expect(await page.getByRole("dialog").count()).toBe(0);
});

test("reduced motion disables automatic playback and animated messages", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signIn(page);
  await goal(page, "Blue mug without automatic animation", false);
  await expect(page.getByTestId("story-sentence")).toHaveText("You asked for Georgian and English product content.");
  await expect(page.getByRole("button", { name: "Play story", exact: true })).toBeVisible();
  expect(await page.locator(".message-packet").count()).toBe(0);
  await expect(page.getByRole("button", { name: "Step 5: Check the result" })).toBeEnabled();
  await page.getByRole("button", { name: "Step 5: Check the result" }).click();
  await expect(page.getByRole("heading", { name: "Your content", exact: true })).toBeVisible();
});
