/** Coordinator boundary only. No routes, sessions, database, or paid jobs exist. */
export const apiEnabled = false;
export { extractServiceRequest, collectLocalModelOffers } from "./model-requests.js";
export type { RequestContext } from "./model-requests.js";
