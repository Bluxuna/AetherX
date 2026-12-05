import { startLocalFixture } from "./local-fixture.js";

// This IPC-only fixture launcher does not enable the production service entry point.
if (!process.send) throw new Error("Local fixture provider requires an isolated IPC launcher");
process.once("message", (bootstrap: Parameters<typeof startLocalFixture>[0]) => {
  void startLocalFixture(bootstrap).then((provider) => {
    const stop = () => {
      provider.close();
      process.disconnect();
    };
    process.once("disconnect", () => provider.close());
    process.once("SIGTERM", stop);
    process.send?.({ providerId: bootstrap.offer.providerId, pid: process.pid, ...provider, close: undefined });
  }).catch(() => {
    process.send?.({ error: "Fixture startup rejected" });
    process.disconnect();
    process.exitCode = 1;
  });
});
