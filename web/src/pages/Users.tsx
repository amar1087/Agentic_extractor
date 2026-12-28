import { KeyRound, Plus, Trash2, Users } from "lucide-react";
import { FormEvent, useState } from "react";
import { Badge, CardHeader, Empty, Loading, PageHeader, Spinner, useToast } from "../components/ui";
import { api, useApi } from "../lib/api";
import { date } from "../lib/format";

type Role = "admin" | "reviewer" | "viewer";
type User = { id: string; email: string; name: string; role: Role; createdAt: string };

const ROLES: { value: Role; label: string; help: string }[] = [
  { value: "reviewer", label: "Reviewer", help: "Upload and review invoices. Good for testers." },
  { value: "viewer", label: "Viewer", help: "Look around only, no uploads or decisions." },
  { value: "admin", label: "Admin", help: "Everything, including settings and users." },
];
const roleTone = (r: Role) => (r === "admin" ? "accent" : r === "reviewer" ? "info" : "muted");

// Admin-only page: the route and nav link are only registered for admins, and the
// /api/users endpoints reject every other role on the server.
export function UsersPage({ meId }: { meId: string }) {
  const users = useApi<User[]>("/users");
  const toast = useToast();
  const [form, setForm] = useState({ name: "", email: "", role: "reviewer" as Role, password: "" });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api("/users", { method: "POST", json: form });
      toast(`${form.email} can now sign in`);
      setForm({ name: "", email: "", role: "reviewer", password: "" });
      users.reload();
    } catch (e: any) { toast(e.issues?.join("; ") ?? e.message, "bad"); } finally { setBusy(false); }
  };

  const changeRole = async (u: User, role: Role) => {
    try {
      await api(`/users/${u.id}`, { method: "PATCH", json: { role } });
      toast(`${u.email} is now ${role}`);
    } catch (e: any) { toast(e.message, "bad"); }
    users.reload();
  };

  const resetPassword = async (u: User) => {
    const password = prompt(`New password for ${u.email} (at least 10 characters)`);
    if (!password) return;
    try {
      await api(`/users/${u.id}`, { method: "PATCH", json: { password } });
      toast(`Password updated for ${u.email}`);
    } catch (e: any) { toast(e.issues?.join("; ") ?? e.message, "bad"); }
  };

  const remove = async (u: User) => {
    if (!confirm(`Remove ${u.email}? They are signed out straight away. Invoices they uploaded stay.`)) return;
    try {
      await api(`/users/${u.id}`, { method: "DELETE" });
      toast(`${u.email} removed`);
      users.reload();
    } catch (e: any) { toast(e.message, "bad"); }
  };

  return (
    <>
      <PageHeader title="Users" subtitle="Who can sign in to this organisation. Only admins see this page." />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_320px]">
        <div className="card">
          <CardHeader title="Accounts" subtitle={users.data ? `${users.data.length} user(s)` : undefined} />
          {!users.data ? <Loading /> : users.data.length === 0 ? <Empty icon={Users} title="No users" /> : (
            <div className="scroll-thin overflow-x-auto">
              <table className="w-full min-w-[620px] text-sm">
                <thead>
                  <tr className="border-b border-line text-left text-xs text-muted">
                    <th className="px-5 py-2.5 font-medium">Name</th>
                    <th className="px-3 font-medium">Email</th>
                    <th className="px-3 font-medium">Role</th>
                    <th className="px-3 font-medium">Added</th>
                    <th className="px-5" />
                  </tr>
                </thead>
                <tbody>
                  {users.data.map((u) => {
                    const isMe = u.id === meId;
                    return (
                      <tr key={u.id} className="border-b border-line/60 last:border-0">
                        <td className="px-5 py-3 font-medium">{u.name} {isMe && <Badge tone="muted">you</Badge>}</td>
                        <td className="px-3 text-muted">{u.email}</td>
                        <td className="px-3">
                          {isMe ? <Badge tone={roleTone(u.role)}>{u.role}</Badge> : (
                            <select className="input py-1 text-sm" value={u.role} onChange={(e) => changeRole(u, e.target.value as Role)} aria-label={`Role for ${u.email}`}>
                              {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                            </select>
                          )}
                        </td>
                        <td className="px-3 text-xs text-muted">{date(u.createdAt)}</td>
                        <td className="whitespace-nowrap px-5 text-right">
                          <button className="btn btn-sm mr-2" onClick={() => resetPassword(u)} title="Reset password" aria-label={`Reset password for ${u.email}`}><KeyRound className="h-3.5 w-3.5" /></button>
                          {!isMe && <button className="btn btn-sm btn-danger" onClick={() => remove(u)} title="Remove user" aria-label={`Remove ${u.email}`}><Trash2 className="h-3.5 w-3.5" /></button>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <form onSubmit={add} className="card h-fit">
          <CardHeader title="Add user" subtitle="Share the email and password with them yourself" />
          <div className="space-y-3 p-5">
            <div><label className="label" htmlFor="new-user-name">Name</label><input id="new-user-name" className="input" value={form.name} onChange={set("name")} required /></div>
            <div><label className="label" htmlFor="new-user-email">Email</label><input id="new-user-email" type="email" className="input" value={form.email} onChange={set("email")} required /></div>
            <div>
              <label className="label" htmlFor="new-user-role">Role</label>
              <select id="new-user-role" className="input" value={form.role} onChange={set("role")}>
                {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              </select>
              <p className="mt-1 text-xs text-muted">{ROLES.find((r) => r.value === form.role)?.help}</p>
            </div>
            <div><label className="label" htmlFor="new-user-password">Password</label><input id="new-user-password" type="text" autoComplete="new-password" className="input font-mono" minLength={10} value={form.password} onChange={set("password")} required /><p className="mt-1 text-xs text-muted">At least 10 characters.</p></div>
            <button className="btn btn-primary w-full justify-center" disabled={busy}>{busy ? <Spinner className="text-white" /> : <Plus className="h-4 w-4" />} Add user</button>
          </div>
        </form>
      </div>
    </>
  );
}
