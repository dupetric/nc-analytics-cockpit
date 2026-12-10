"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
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
  const t = useTranslations("settings.teams");
  const tc = useTranslations("common");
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
    load().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const roots = useMemo(() => teams.filter((team) => !team.parentKey), [teams]);

  function childrenOf(key: string): AdminTeam[] {
    return teams.filter((team) => team.parentKey === key);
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
      setSuccess(t("created"));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function rename(team: AdminTeam) {
    const name = window.prompt(t("newNameFor", { name: team.name }), team.name);
    if (!name || name === team.name) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/teams/${team.id}`, { method: "PATCH", body: JSON.stringify({ name }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function reparent(team: AdminTeam, parentKey: string) {
    setError(null);
    try {
      await fetchJson(`/api/admin/teams/${team.id}`, { method: "PATCH", body: JSON.stringify({ parentKey: parentKey || null }) });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function removeTeam(team: AdminTeam) {
    if (!window.confirm(t("confirmDelete", { name: team.name }))) return;
    setError(null);
    try {
      await fetchJson(`/api/admin/teams/${team.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const renderRow = (team: AdminTeam): React.ReactNode => (
    <tr key={team.id}>
      <td>
        <b>{team.name}</b> <span className="hint-text">({team.key})</span>
      </td>
      <td>{team.memberCount}</td>
      <td>{team.childCount}</td>
      <td>
        <select
          className="field-input"
          style={{ maxWidth: 190 }}
          value={team.parentKey ?? ""}
          onChange={(e) => reparent(team, e.target.value)}
        >
          <option value="">{t("noParent")}</option>
          {teams
            .filter((x) => x.id !== team.id)
            .map((x) => (
              <option key={x.id} value={x.key}>
                {x.name}
              </option>
            ))}
        </select>
      </td>
      <td className="row-actions">
        <button type="button" className="btn small" onClick={() => rename(team)}>
          {t("rename")}
        </button>
        <button type="button" className="btn danger small" onClick={() => removeTeam(team)}>
          {tc("delete")}
        </button>
      </td>
    </tr>
  );

  const renderChildren = (key: string): React.ReactNode => {
    const kids = childrenOf(key);
    if (kids.length === 0) return null;
    return (
      <div className="tree-child">
        {kids.map((kid) => (
          <div key={kid.id}>
            <table className="admin-table">
              <tbody>{renderRow(kid)}</tbody>
            </table>
            {renderChildren(kid.key)}
          </div>
        ))}
      </div>
    );
  };

  return (
    <section className="settings-section">
      {error && <p className="error-text" role="alert">{error}</p>}
      {success && <p className="success-text">{success}</p>}

      <div className="admin-card">
        <div className="card-title">{t("title")}</div>
        <p className="hint-text">{t("hint")}</p>
        <div className="tablewrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>{t("col.team")}</th>
                <th>{t("col.members")}</th>
                <th>{t("col.subs")}</th>
                <th>{t("col.parent")}</th>
                <th className="row-actions" />
              </tr>
            </thead>
            <tbody>
              {roots.map((root) => (
                <Fragment key={root.id}>
                  {renderRow(root)}
                  {renderChildren(root.key)}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        {teams.length === 0 && <p className="empty-text">{t("noTeams")}</p>}
      </div>

      <div className="admin-card">
        <div className="card-title">{t("newTeam")}</div>
        <div className="teams-add">
          <div className="field-row">
            <label className="field-label">{t("key")}</label>
            <input className="field-input" value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="team-key" />
          </div>
          <div className="field-row">
            <label className="field-label">{t("nameLabel")}</label>
            <input className="field-input" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Team Name" />
          </div>
          <div className="field-row">
            <label className="field-label">{t("parentLabel")}</label>
            <select className="field-input" value={newParent} onChange={(e) => setNewParent(e.target.value)}>
              <option value="">{t("noParent")}</option>
              {teams.map((team) => (
                <option key={team.id} value={team.key}>
                  {team.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field-actions">
            <button type="button" className="btn primary" disabled={busy || !newKey || !newName} onClick={addTeam}>
              {t("create")}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
