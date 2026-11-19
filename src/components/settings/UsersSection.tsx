"use client";

import { useEffect, useState } from "react";
import { GLOBAL_ROLES, ROLE_LABEL, ROLES, isRole, isTeamRole, type Role } from "@/lib/roles";
import type { AdminTeam, AdminUser } from "@/lib/admin";

const TEAM_ROLES = ROLES.filter((r) => r !== "admin");

type Form = {
  username: string;
  name: string;
  email: string;
  role: Role;
  password: string;
  memberships: { team: string; role: Role }[];
};

const EMPTY_FORM: Form = { username: "", name: "", email: "", role: "employee", password: "", memberships: [] };

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      msg = typeof body?.error === "string" ? body.error : msg;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

export function UsersSection() {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [teams, setTeams] = useState<AdminTeam[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [editMembershipsFor, setEditMembershipsFor] = useState<number | null>(null);
  const [draft, setDraft] = useState<{ team: string; role: Role }[]>([]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function load() {
    const [u, t] = await Promise.all([fetchJson<AdminUser[]>("/api/admin/users"), fetchJson<AdminTeam[]>("/api/admin/teams")]);
    setUsers(u);
    setTeams(t);
  }

  useEffect(() => {
    load().catch((e) => setError(e.message ?? String(e)));
  }, []);

  async function createUser() {
    setError(null);
    setSuccess(null);
    setBusy(true);
    try {
      await fetchJson("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({
          username: form.username,
          name: form.name,
          email: form.email || null,
          role: form.role,
          password: form.password,
          memberships: form.memberships.filter((m) => m.team),
        }),
      });
      setCreating(false);
      setForm(EMPTY_FORM);
      setSuccess("Benutzer angelegt.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function patchUser(id: number, patch: Record<string, unknown>) {
    setError(null);
    try {
      await fetchJson(`/api/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function openMembershipEditor(user: AdminUser) {
    setEditMembershipsFor(user.id);
    setDraft(user.memberships.map((m) => ({ team: m.team, role: m.role })));
  }

  function changeDraft(index: number, patch: Partial<{ team: string; role: Role }>) {
    setDraft((d) => d.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  }

  async function saveMemberships(id: number) {
    setError(null);
    setBusy(true);
    try {
      await patchUser(id, { memberships: draft.filter((m) => m.team) });
      setEditMembershipsFor(null);
      setSuccess("Mitgliedschaften gespeichert.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function resetPassword(id: number, username: string) {
    const pw = window.prompt(`Neues Passwort für "${username}" (mind. 8 Zeichen):`);
    if (!pw) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/users/${id}/password`, { method: "POST", body: JSON.stringify({ password: pw }) });
      setSuccess(`Passwort für "${username}" gesetzt.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function removeUser(u: AdminUser) {
    if (!window.confirm(`Benutzer "${u.username ?? u.subject}" wirklich löschen?`)) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/users/${u.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      {success && <p className="success-text">{success}</p>}

      <div className="admin-card">
        <div className="card-title">Alle Benutzer</div>
        {users.length === 0 ? (
          <p className="empty-text">Keine Benutzer vorhanden.</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Benutzer</th>
                  <th>Name</th>
                  <th>Globale Rolle</th>
                  <th>Team-Rollen (Mitgliedschaften)</th>
                  <th>Aktiv</th>
                  <th className="row-actions" />
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.username ?? u.subject}</td>
                    <td>{u.name || "–"}</td>
                    <td>
                      <select
                        className="field-input"
                        style={{ maxWidth: 180 }}
                        value={u.role}
                        onChange={(e) => isRole(e.target.value) && patchUser(u.id, { role: e.target.value })}
                      >
                        {GLOBAL_ROLES.map((r) => (
                          <option key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      {u.memberships.length === 0 ? (
                        <em className="hint-text">(admin – kein Team)</em>
                      ) : (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                          {u.memberships.map((m) => (
                            <span key={m.team} className="chip on">
                              {m.team} · {ROLE_LABEL[m.role]}
                            </span>
                          ))}
                        </div>
                      )}
                      <div>
                        <button type="button" className="linkbtn" onClick={() => openMembershipEditor(u)}>
                          Rollen je Team bearbeiten
                        </button>
                      </div>
                      {editMembershipsFor === u.id && (
                        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                          {draft.map((m, i) => (
                            <div key={i} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                              <select className="field-input" style={{ maxWidth: 160 }} value={m.team} onChange={(e) => changeDraft(i, { team: e.target.value })}>
                                <option value="" disabled>
                                  Team…
                                </option>
                                {teams.map((t) => (
                                  <option key={t.id} value={t.key}>
                                    {t.name}
                                  </option>
                                ))}
                              </select>
                              <select className="field-input" style={{ maxWidth: 180 }} value={m.role} onChange={(e) => isTeamRole(e.target.value) && changeDraft(i, { role: e.target.value as Role })}>
                                {TEAM_ROLES.map((r) => (
                                  <option key={r} value={r}>
                                    {ROLE_LABEL[r]}
                                  </option>
                                ))}
                              </select>
                              <button type="button" className="btn danger small" onClick={() => setDraft((d) => d.filter((_, j) => j !== i))}>
                                Entfernen
                              </button>
                            </div>
                          ))}
                          <div>
                            <button
                              type="button"
                              className="btn small"
                              onClick={() => setDraft((d) => [...d, { team: "", role: "employee" }])}
                            >
                              + Mitgliedschaft
                            </button>{" "}
                            <button type="button" className="btn primary small" disabled={busy} onClick={() => saveMemberships(u.id)}>
                              Speichern
                            </button>{" "}
                            <button type="button" className="btn small" onClick={() => setEditMembershipsFor(null)}>
                              Abbrechen
                            </button>
                          </div>
                        </div>
                      )}
                    </td>
                    <td>
                      <label className="switch" title={u.is_active ? "Aktiv" : "Inaktiv"}>
                        <input type="checkbox" checked={u.is_active} onChange={() => patchUser(u.id, { is_active: !u.is_active })} />
                        <span className="track" />
                      </label>
                    </td>
                    <td className="row-actions">
                      <button type="button" className="btn small" onClick={() => resetPassword(u.id, u.username ?? u.subject)}>
                        Passwort
                      </button>
                      <button type="button" className="btn danger small" onClick={() => removeUser(u)}>
                        Löschen
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="admin-card">
        <div className="card-title">{creating ? "Neuer Benutzer" : "Benutzer verwaltung"}</div>
        {!creating ? (
          <div className="field-actions">
            <button type="button" className="btn primary" onClick={() => setCreating(true)}>
              + Benutzer anlegen
            </button>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 480 }}>
            <div className="field-row">
              <label className="field-label">Benutzername</label>
              <input className="field-input" value={form.username} onChange={(e) => set("username", e.target.value)} />
            </div>
            <div className="field-row">
              <label className="field-label">Name</label>
              <input className="field-input" value={form.name} onChange={(e) => set("name", e.target.value)} />
            </div>
            <div className="field-row">
              <label className="field-label">E-Mail (optional)</label>
              <input className="field-input" type="email" value={form.email} onChange={(e) => set("email", e.target.value)} />
            </div>
            <div className="field-row">
              <label className="field-label">Globale Rolle</label>
              <select className="field-input" value={form.role} onChange={(e) => isRole(e.target.value) && set("role", e.target.value as Role)}>
                {GLOBAL_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </select>
              <p className="hint-text">
                {form.role === "admin"
                  ? "admin braucht keine Teams und sieht das komplette System."
                  : "Alle anderen Rollen (Teamlead, Leitung, Berichts-Editor*in) werden je Team vergeben – siehe unten."}
              </p>
            </div>
            <div className="field-row">
              <label className="field-label">Team-Rollen (Mitgliedschaften)</label>
              {form.memberships.map((m, i) => (
                <div key={`${i}-${m.team}-${m.role}`} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <select className="field-input" style={{ maxWidth: 160 }} value={m.team} onChange={(e) => set("memberships", form.memberships.map((mm, j) => (j === i ? { ...mm, team: e.target.value } : mm)))}>
                    <option value="" disabled>
                      Team…
                    </option>
                    {teams.map((t) => (
                      <option key={t.id} value={t.key}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                  <select className="field-input" style={{ maxWidth: 180 }} value={m.role} onChange={(e) => isTeamRole(e.target.value) && set("memberships", form.memberships.map((mm, j) => (j === i ? { ...mm, role: e.target.value as Role } : mm)))}>
                    {TEAM_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {ROLE_LABEL[r]}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn danger small" onClick={() => set("memberships", form.memberships.filter((_, j) => j !== i))}>
                    Entfernen
                  </button>
                </div>
              ))}
              <div>
                <button type="button" className="btn small" onClick={() => set("memberships", [...form.memberships, { team: "", role: "employee" }])}>
                  + Mitgliedschaft
                </button>
              </div>
            </div>
            <div className="field-row">
              <label className="field-label">Initiales Passwort</label>
              <input className="field-input" type="password" value={form.password} onChange={(e) => set("password", e.target.value)} autoComplete="new-password" />
            </div>
            <div className="field-actions">
              <button type="button" className="btn primary" disabled={busy} onClick={createUser}>
                Anlegen
              </button>
              <button type="button" className="btn" onClick={() => setCreating(false)}>
                Abbrechen
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
