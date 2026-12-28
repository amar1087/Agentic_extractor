// e2e/fake-llm.ts
// PURPOSE: Deterministic "model" for browser tests. It reads the invoice text in the
// prompt (the simple format below) and answers like Ollama would, so the real agent
// chain runs end to end without a GPU. Reminder prompts get a fixed draft.
//
//   From: <vendor>              Invoice Number: <id>
//   Issue Date / Due Date: YYYY-MM-DD
//   Item: <description> | <qty> | <unit price> | <line total>
//   Subtotal / Tax / Grand Total: <number>

import { startFakeLLM } from "../tests/helpers/fake-llm.js";

const field = (text: string, label: string) => text.match(new RegExp(`^${label}:\\s*(.+)$`, "mi"))?.[1]?.trim() ?? null;
const num = (text: string, label: string) => Number(field(text, label));

export function extractFromText(text: string) {
  const items = [...text.matchAll(/^Item:\s*(.+?)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*$/gm)].map((m) => ({
    description: m[1], quantity: Number(m[2]), unitPrice: Number(m[3]), total: Number(m[4]),
  }));
  return {
    vendor: { name: field(text, "From"), taxId: field(text, "Tax ID"), address: null, email: null },
    invoiceMeta: { invoiceId: field(text, "Invoice Number"), issueDate: field(text, "Issue Date"), dueDate: field(text, "Due Date"), currency: field(text, "Currency") ?? "USD" },
    items,
    totals: { subtotal: num(text, "Subtotal"), tax: num(text, "Tax"), grandTotal: num(text, "Grand Total") },
  };
}

export async function startE2ELLM() {
  const llm = await startFakeLLM();
  llm.setDefault((req) => {
    const prompt = String(req.body.messages?.find((m) => m.role === "user")?.content ?? "");
    const content = /payment reminder/i.test(prompt)
      ? { subject: "Reminder: invoice payment", body: "Hi team,\n\nThis invoice needs paying.\n\n— Agentic Extractor" }
      : extractFromText(prompt.split("INVOICE:").pop()!);
    return { body: { message: { role: "assistant", content: JSON.stringify(content) } } };
  });
  return llm;
}
