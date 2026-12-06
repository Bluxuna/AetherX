/** Coordinator boundary only. No routes, sessions, database, or paid jobs exist. */
/** The original skeleton comment is historical. S5 exports embeddable routes below. S7-01: the process entry is `main.ts` (dashboard + coordinator); `apiEnabled` is a legacy library flag. */
export const apiEnabled = false;
export { extractServiceRequest, collectLocalModelOffers } from "./model-requests.js";
export type { RequestContext } from "./model-requests.js";
export { createDashboardRoutes } from "./dashboard-routes.js";
export { createPostgresDashboardStore } from "./dashboard-store.js";
export type { DashboardStore } from "./dashboard-store.js";
export { createPostgresRecordChannel } from "./record-channel.js";
export { createAutomaticReplyRuntime } from "./automatic-replies.js";
