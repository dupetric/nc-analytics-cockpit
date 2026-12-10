"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { AdminTeam } from "@/lib/admin";
import { fetchSettingsJson, formatSettingsError, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

type FlatTeam = { team: AdminTeam; depth: number };

/** Flattens the team hierarchy into valid table rows with nesting depth. */
function flattenTeams(teams: AdminTeam[]): FlatTeam[] {
  const byParent = new Map<string | null, AdminTeam[]>();
  for (const team of teams) {
    const key = team.parentKey ?? null;
    const list = byParent.get(key) ?? [];
    list.push(team);
    byParent.set(key, list);
  }
  const out: FlatTeam[] = [];
  const seen = new Set<number>();
  const walk = (parentKey: string | null, depth: number) => {
    for (const team of byParent.get(parentKey) ?? []) {
      if (seen.has(team.id)) continue;
      seen.add(team.id);
      out.push({ team, depth });
      walk(team.key, depth + 1);
    }
  };
  walk(null, 0);
  // Fallback for any orphaned row whose parent key is missing.
  for (const team of teams) {
    if (!seen.has(team.id)) out.push({ team, depth: 0 });
  }
  return out;
}

export function TeamsSection() {
  const t = useTranslations("settings.teams");
  const tErr = useTranslations("settings.loadError");
  const tc = useTranslations("common");
  const baseId = useId();
  const [teams, setTeams] = useState<AdminTeam[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newName, setNewName] = useState("");
  const [newParent, setNewParent] = useState("");
  const [busy, setBusy] = useState(false);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const data = await fetchSettingsJson<AdminTeam[]>("/api/admin/teams");
      if (reqId !== reqIdRef.current) return;
      setTeams(data);
      setLoaded(true);
      setLoadError(null);
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setLoadError(toSettingsFetchError(e));
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      reqIdRef.current += 1;
    };
  }, [load]);

  const rows = useMemo(() => flattenTeams(teams), [teams]);

  async function addTeam() {
    setError(null);
    setSuccess(null);
    setBusy(true);
    try {
      await fetchSettingsJson("/api/admin/teams", {
        method: "POST",
        body: JSON.stringify({ key: newKey, name: newName, parentKey: newParent || null }),
      });
      setNewKey("");
      setNewName("");
      setNewParent("");
      setCreating(false);
      setSuccess(t("created"));
      await load();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    } finally {
      setBusy(false);
    }
  }

  async function rename(team: AdminTeam) {
    const name = window.prompt(t("newNameFor", { name: team.name }), team.name);
    if (!name || name === team.name) return;
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/teams/${team.id}`, { method: "PATCH", body: JSON.stringify({ name }) });
      await load();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    }
  }

  async function reparent(team: AdminTeam, parentKey: string) {
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/teams/${team.id}`, { method: "PATCH", body: JSON.stringify({ parentKey: parentKey || null }) });
      await load();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    }
  }

  async function removeTeam(team: AdminTeam) {
    if (!window.confirm(t("confirmDelete", { name: team.name }))) return;
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/teams/${team.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    }
  }

  if (!loaded && loadError) {
    return (
      <section className="settings-section">
        <SettingsLoadError error={loadError} onRetry={() => void load()} retrying={loading} />
      </section>
    );
  }
  if (!loaded) {
    return (
      <section className="settings-section">
        <p className="empty-text">{tc("loading")}</p>
      </section>
    );
  }

  return (
    <section className="settings-section">
      {error && (
        <p className="settings-alert error" role="alert">
          {error}
        </p>
      )}
      {success && (
        <p className="settings-alert ok" role="status" aria-live="polite">
          {success}
        </p>
      )}

      {creating && (
        <div className="admin-card">
          <div className="settings-card-head">
            <h3 className="card-title">{t("newTeam")}</h3>
          </div>
          <div className="settings-form-grid">
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-key`}>
                {t("key")}
              </label>
              <input
                id={`${baseId}-key`}
                className="field-input"
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder="team-key"
              />
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-name`}>
                {t("nameLabel")}
              </label>
              <input
                id={`${baseId}-name`}
                className="field-input"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Team Name"
              />
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-parent`}>
                {t("parentLabel")}
              </label>
              <select
                id={`${baseId}-parent`}
                className="field-input"
                value={newParent}
                onChange={(e) => setNewParent(e.target.value)}
              >
                <option value="">{t("noParent")}</option>
                {teams.map((team) => (
                  <option key={team.id} value={team.key}>
                    {team.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="settings-card-footer">
            <button type="button" className="btn primary" disabled={busy || !newKey || !newName} onClick={addTeam}>
              {t("create")}
            </button>
            <button type="button" className="btn quiet" onClick={() => setCreating(false)}>
              {tc("cancel")}
            </button>
          </div>
        </div>
      )}

      <div className="admin-card">
        <div className="settings-card-head">
          <div className="settings-card-header-stack">
            <h3 className="card-title">{t("title")}</h3>
            <p className="hint-text">{t("hint")}</p>
          </div>
          {!creating && (
            <button type="button" className="btn primary small" onClick={() => setCreating(true)}>
              + {t("newButton")}
            </button>
          )}
        </div>
        {rows.length === 0 ? (
          <p className="empty-text">{t("noTeams")}</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>{t("col.team")}</th>
                  <th className="n">{t("col.members")}</th>
                  <th className="n">{t("col.subs")}</th>
                  <th>{t("col.parent")}</th>
                  <th className="row-actions" />
                </tr>
              </thead>
              <tbody>
                {rows.map(({ team, depth }) => (
                  <tr key={team.id}>
                    <td>
                      <span
                        className={`team-tree-cell${depth > 0 ? " sub" : ""}`}
                        style={depth > 0 ? { paddingLeft: `${depth * 18}px` } : undefined}
                      >
                        {depth > 0 && (
                          <span className="team-tree-branch" aria-hidden="true">
                            ↳
                          </span>
                        )}
                        <b>{team.name}</b> <span className="hint-text mono">({team.key})</span>
                      </span>
                    </td>
                    <td className="n">{team.memberCount}</td>
                    <td className="n">{team.childCount}</td>
                    <td>
                      <select
                        className="field-input settings-compact-select"
                        aria-label={`${t("col.parent")}: ${team.name}`}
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
