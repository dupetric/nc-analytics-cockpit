"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import type { AdminTeam } from "@/lib/admin";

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

export function TeamsSection() {
  const [teams, setTeams] = useState<AdminTeam[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [newKey, setNewKey] = useState("");
  const [newName, setNewName] = useState("");
  const [newParent, setNewParent] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    setTeams(await fetchJson<AdminTeam[]>("/api/admin/teams"));
  }

  useEffect(() => {
    load().catch((e) => setError(e.message ?? String(e)));
  }, []);

  const roots = useMemo(() => teams.filter((t) => !t.parentKey), [teams]);

  function childrenOf(key: string): AdminTeam[] {
    return teams.filter((t) => t.parentKey === key);
  }

  async function addTeam() {
    setError(null);
    setBusy(true);
    try {
      await fetchJson("/api/admin/teams", {
        method: "POST",
        body: JSON.stringify({ key: newKey, name: newName, parentKey: newParent || null }),
      });
      setNewKey("");
      setNewName("");
      setNewParent("");
      setSuccess("Team angelegt.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function rename(t: AdminTeam) {
    const name = window.prompt(`Neuer Name für "${t.name}":`, t.name);
    if (!name || name === t.name) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/teams/${t.id}`, { method: "PATCH", body: JSON.stringify({ name }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function reparent(t: AdminTeam, parentKey: string) {
    setError(null);
    try {
      await fetchJson(`/api/admin/teams/${t.id}`, { method: "PATCH", body: JSON.stringify({ parentKey: parentKey || null }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function removeTeam(t: AdminTeam) {
    if (!window.confirm(`Team "${t.name}" (${t.key}) wirklich löschen?`)) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/teams/${t.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const renderRow = (t: AdminTeam): React.ReactNode => (
    <tr key={t.id}>
      <td>
        <b>{t.name}</b> <span className="hint-text">({t.key})</span>
      </td>
      <td>{t.memberCount}</td>
      <td>{t.childCount}</td>
      <td>
        <select
          className="field-input"
          style={{ maxWidth: 190 }}
          value={t.parentKey ?? ""}
          onChange={(e) => reparent(t, e.target.value)}
        >
          <option value="">− kein Parent −</option>
          {teams
            .filter((x) => x.id !== t.id)
            .map((x) => (
              <option key={x.id} value={x.key}>
                {x.name}
              </option>
            ))}
        </select>
      </td>
      <td className="row-actions">
        <button type="button" className="btn small" onClick={() => rename(t)}>
          Umbenennen
        </button>
        <button type="button" className="btn danger small" onClick={() => removeTeam(t)}>
          Löschen
        </button>
      </td>
    </tr>
  );

  const renderChildren = (key: string): React.ReactNode => {
    const kids = childrenOf(key);
    if (kids.length === 0) return null;
    return (
      <div className="tree-child">
        {kids.map((k) => (
          <div key={k.id}>
            <table className="admin-table">
              <tbody>{renderRow(k)}</tbody>
            </table>
            {renderChildren(k.key)}
          </div>
        ))}
      </div>
    );
  };

  return (
    <section className="settings-section">
      {error && <p className="error-text">{error}</p>}
      {success && <p className="success-text">{success}</p>}

      <div className="admin-card">
        <div className="card-title">Teams & Subteams</div>
        <p className="hint-text">
          Ein Team kann ein Parent-Team haben (Subteam). Dashboard-Scopes betreffen vorerst die beiden
          Seeds <code>basic</code> und <code>technical</code>.
        </p>
        <div className="tablewrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Team</th>
                <th>Mitglieder</th>
                <th>Subteams</th>
                <th>Parent</th>
                <th className="row-actions" />
              </tr>
            </thead>
            <tbody>
              {roots.map((r) => (
                <Fragment key={r.id}>
                  {renderRow(r)}
                  {renderChildren(r.key)}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        {teams.length === 0 && <p className="empty-text">Keine Teams vorhanden.</p>}
      </div>

      <div className="admin-card">
        <div className="card-title">Neues Team</div>
        <div className="teams-add">
          <div className="field-row">
            <label className="field-label">Key (basic, sla_2, …)</label>
            <input className="field-input" value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="team-key" />
          </div>
          <div className="field-row">
            <label className="field-label">Name</label>
            <input className="field-input" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Team Name" />
          </div>
          <div className="field-row">
            <label className="field-label">Parent (Subteam von)</label>
            <select className="field-input" value={newParent} onChange={(e) => setNewParent(e.target.value)}>
              <option value="">− kein Parent (Parent-Team) −</option>
              {teams.map((t) => (
                <option key={t.id} value={t.key}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field-actions">
            <button type="button" className="btn primary" disabled={busy || !newKey || !newName} onClick={addTeam}>
              Anlegen
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
