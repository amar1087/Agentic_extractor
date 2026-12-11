// src/server/index.ts
// PURPOSE: API server + worker in one process for local use and demos.
//   - the Express app from app.ts (REST API, SSE stream, OAuth callback, built UI)
//   - background loops: Gmail polling and the reminder agent
// In AWS the worker half (queue consumer, schedulers) runs as separate ECS tasks.

import { getGraph } from "../agent/graph.js";
import { config } from "../config.js";
import { syncAllMailboxes } from "../ingestion/gmail/sync.js";
import { recoverJobs } from "../queue/queue.js";
import { runReminderAgent } from "../reminders/agent.js";
import { app } from "./app.js";

async function main() {
  await getGraph(); // creates the LangGraph checkpoint tables on first boot
  const recovered = await recoverJobs();

  app.listen(config.port, () => {
    console.log(`▶ Agentic Extractor API on http://localhost:${config.port}  (recovered ${recovered} queued job(s))`);
  });

  const every = (minutes: number, fn: () => Promise<unknown>, label: string) => {
    const run = () => fn().catch((err) => console.warn(`${label} failed: ${err.message}`));
    setTimeout(run, 10_000);
    setInterval(run, minutes * 60_000);
  };
  every(config.gmail.pollMinutes, syncAllMailboxes, "Gmail poll");
  every(config.reminderIntervalMinutes, () => runReminderAgent(), "Reminder agent");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
