// e2e/server.ts
// PURPOSE: Boots the real API (serving the built dashboard) for Playwright against a
// throwaway database and the deterministic fake model. Started by playwright.config.ts.

import { E2E_ENV, E2E_HOST, USERS } from "./env.js";
import { startE2ELLM } from "./fake-llm.js";
import { prepareDatabase } from "../tests/helpers/global-db.js";

Object.assign(process.env, E2E_ENV);

await prepareDatabase(E2E_ENV.DATABASE_URL);
const llm = await startE2ELLM();
process.env.LLM_BASE_URL = llm.url;

// Fresh data on every start: wipe, then seed one org with a user per role
const { resetDb, prisma } = await import("../tests/helpers/db.js");
const { hashPassword } = await import("../src/auth/session.js");
await resetDb();
const org = await prisma.organization.create({ data: { id: "e2e-org", name: "E2E Books Ltd", billingEmail: "ap@e2e.test", plan: "pro" } });
for (const u of Object.values(USERS)) {
  await prisma.user.create({ data: { orgId: org.id, email: u.email, name: u.name, role: u.role, passwordHash: hashPassword(u.password) } });
}
await prisma.tenantConfig.create({ data: { orgId: org.id, reviewerEmails: [], supportedCurrencies: [], reminderRecipients: [] } });
await prisma.vendorWhitelist.create({ data: { orgId: org.id, vendorName: "Acme Corporation", approvedBy: "seed" } });

// index.ts listens on every interface; the e2e server (seeded with known passwords)
// must only be reachable from this machine
const { app } = await import("../src/server/app.js");
const listen = app.listen.bind(app);
app.listen = ((port: number, onListening?: () => void) => listen(port, E2E_HOST, onListening)) as typeof app.listen;

await import("../src/server/index.js");
