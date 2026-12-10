"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { GLOBAL_ROLES, ROLE_LABEL, isRole, isTeamRole, type Role } from "@/lib/roles";
import type { AdminTeam, AdminUser } from "@/lib/admin";
import { fetchSettingsJson, formatSettingsError, toSettingsFetchError, type SettingsFetchError } from "./api";
import { SettingsLoadError } from "./SettingsLoadError";

const TEAM_ROLES = ["employee", "teamlead", "head_of", "report_editor"] as const;

type Form = {
  username: string;
  name: string;
  email: string;
  role: Role;
  password: string;
  memberships: { team: string; role: Role }[];
};

const EMPTY_FORM: Form = { username: "", name: "", email: "", role: "employee", password: "", memberships: [] };

export function UsersSection() {
  const t = useTranslations("settings.users");
  const tErr = useTranslations("settings.loadError");
  const tc = useTranslations("common");
  const baseId = useId();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [teams, setTeams] = useState<AdminTeam[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<SettingsFetchError | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [editMembershipsFor, setEditMembershipsFor] = useState<number | null>(null);
  const [draft, setDraft] = useState<{ team: string; role: Role }[]>([]);
  const reqIdRef = useRef(0);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const [u, team] = await Promise.all([
        fetchSettingsJson<AdminUser[]>("/api/admin/users"),
        fetchSettingsJson<AdminTeam[]>("/api/admin/teams"),
      ]);
      if (reqId !== reqIdRef.current) return;
      setUsers(u);
      setTeams(team);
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

  async function createUser() {
    setError(null);
    setSuccess(null);
    setBusy(true);
    try {
      await fetchSettingsJson("/api/admin/users", {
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
      setSuccess(t("created"));
      await load();
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    } finally {
      setBusy(false);
    }
  }

  async function patchUser(id: number, patch: Record<string, unknown>): Promise<boolean> {
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
      await load();
      return true;
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
      return false;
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
      const ok = await patchUser(id, { memberships: draft.filter((m) => m.team) });
      if (ok) {
        setEditMembershipsFor(null);
        setSuccess(t("savedMemberships"));
      }
    } finally {
      setBusy(false);
    }
  }

  async function resetPassword(id: number, username: string) {
    const pw = window.prompt(t("pwFor", { name: username }));
    if (!pw) return;
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/users/${id}/password`, { method: "POST", body: JSON.stringify({ password: pw }) });
      setSuccess(t("pwSet", { name: username }));
    } catch (e) {
      setError(formatSettingsError(e, tErr("actionFailed")));
    }
  }

  async function removeUser(u: AdminUser) {
    if (!window.confirm(t("confirmDelete", { name: u.username ?? u.subject }))) return;
    setError(null);
    try {
      await fetchSettingsJson(`/api/admin/users/${u.id}`, { method: "DELETE" });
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
            <h3 className="card-title">{t("newUser")}</h3>
          </div>
          <div className="settings-form-grid">
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-username`}>
                {t("label.username")}
              </label>
              <input
                id={`${baseId}-username`}
                className="field-input"
                value={form.username}
                onChange={(e) => set("username", e.target.value)}
              />
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-name`}>
                {t("label.fullName")}
              </label>
              <input
                id={`${baseId}-name`}
                className="field-input"
                value={form.name}
                onChange={(e) => set("name", e.target.value)}
              />
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-email`}>
                {t("label.email")}
              </label>
              <input
                id={`${baseId}-email`}
                className="field-input"
                type="email"
                value={form.email}
                onChange={(e) => set("email", e.target.value)}
              />
            </div>
            <div className="field-row">
              <label className="field-label" htmlFor={`${baseId}-pw`}>
                {t("label.initialPassword")}
              </label>
              <input
                id={`${baseId}-pw`}
                className="field-input"
                type="password"
                value={form.password}
                onChange={(e) => set("password", e.target.value)}
                autoComplete="new-password"
              />
            </div>
          </div>

          <div className="field-row">
            <label className="field-label" htmlFor={`${baseId}-role`}>
              {t("label.globalRole")}
            </label>
            <select
              id={`${baseId}-role`}
              className="field-input"
              value={form.role}
              onChange={(e) => isRole(e.target.value) && set("role", e.target.value as Role)}
            >
              {GLOBAL_ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
            <p className="hint-text">{form.role === "admin" ? t("adminHint") : t("otherHint")}</p>
          </div>

          <div className="field-row">
            <span className="field-label">{t("label.teamRoles")}</span>
            {form.memberships.map((m, i) => (
              <div key={`${i}-${m.team}-${m.role}`} className="settings-inline-row">
                <select
                  className="field-input"
                  aria-label={t("membershipTeam")}
                  value={m.team}
                  onChange={(e) => set("memberships", form.memberships.map((mm, j) => (j === i ? { ...mm, team: e.target.value } : mm)))}
                >
                  <option value="" disabled>
                    {t("membershipTeam")}
                  </option>
                  {teams.map((tm) => (
                    <option key={tm.id} value={tm.key}>
                      {tm.name}
                    </option>
                  ))}
                </select>
                <select
                  className="field-input"
                  aria-label={t("col.teamRoles")}
                  value={m.role}
                  onChange={(e) =>
                    isTeamRole(e.target.value) &&
                    set("memberships", form.memberships.map((mm, j) => (j === i ? { ...mm, role: e.target.value as Role } : mm)))
                  }
                >
                  {TEAM_ROLES.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABEL[r]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn danger small"
                  onClick={() => set("memberships", form.memberships.filter((_, j) => j !== i))}
                >
                  {tc("remove")}
                </button>
              </div>
            ))}
            <div>
              <button
                type="button"
                className="btn small"
                onClick={() => set("memberships", [...form.memberships, { team: "", role: "employee" }])}
              >
                {t("membershipAdd")}
              </button>
            </div>
          </div>

          <div className="settings-card-footer">
            <button type="button" className="btn primary" disabled={busy} onClick={createUser}>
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
          <h3 className="card-title">{t("allUsers")}</h3>
          {!creating && (
            <button type="button" className="btn primary small" onClick={() => setCreating(true)}>
              + {t("createUser")}
            </button>
          )}
        </div>
        {users.length === 0 ? (
          <p className="empty-text">{t("noUsers")}</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>{t("col.user")}</th>
                  <th>{t("col.fullName")}</th>
                  <th>{t("col.globalRole")}</th>
                  <th>{t("col.teamRoles")}</th>
                  <th>{t("col.active")}</th>
                  <th className="row-actions" />
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const label = u.username ?? u.subject;
                  return (
                    <tr key={u.id}>
                      <td>
                        <b>{label}</b>
                      </td>
                      <td>{u.name || "–"}</td>
                      <td>
                        <select
                          className="field-input settings-compact-select"
                          aria-label={`${t("col.globalRole")}: ${label}`}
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
                          <em className="hint-text">{t("noMembership")}</em>
                        ) : (
                          <div className="settings-chip-list">
                            {u.memberships.map((m) => (
                              <span key={m.team} className="chip on">
                                {m.team} · {ROLE_LABEL[m.role]}
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="settings-inline-action">
                          <button type="button" className="linkbtn" onClick={() => openMembershipEditor(u)}>
                            {t("editMemberships")}
                          </button>
                        </div>
                        {editMembershipsFor === u.id && (
                          <div className="settings-inline-editor">
                            {draft.map((m, i) => (
                              <div key={i} className="settings-inline-row">
                                <select
                                  className="field-input"
                                  aria-label={t("membershipTeam")}
                                  value={m.team}
                                  onChange={(e) => changeDraft(i, { team: e.target.value })}
                                >
                                  <option value="" disabled>
                                    {t("membershipTeam")}
                                  </option>
                                  {teams.map((tm) => (
                                    <option key={tm.id} value={tm.key}>
                                      {tm.name}
                                    </option>
                                  ))}
                                </select>
                                <select
                                  className="field-input"
                                  aria-label={t("col.teamRoles")}
                                  value={m.role}
                                  onChange={(e) => isTeamRole(e.target.value) && changeDraft(i, { role: e.target.value as Role })}
                                >
                                  {TEAM_ROLES.map((r) => (
                                    <option key={r} value={r}>
                                      {ROLE_LABEL[r]}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  className="btn danger small"
                                  onClick={() => setDraft((d) => d.filter((_, j) => j !== i))}
                                >
                                  {tc("remove")}
                                </button>
                              </div>
                            ))}
                            <div className="field-actions">
                              <button
                                type="button"
                                className="btn small"
                                onClick={() => setDraft((d) => [...d, { team: "", role: "employee" }])}
                              >
                                {t("membershipAdd")}
                              </button>
                              <button type="button" className="btn small primary" disabled={busy} onClick={() => saveMemberships(u.id)}>
                                {t("saveMemberships")}
                              </button>
                              <button type="button" className="btn small quiet" onClick={() => setEditMembershipsFor(null)}>
                                {tc("cancel")}
                              </button>
                            </div>
                          </div>
                        )}
                      </td>
                      <td>
                        <label className="switch" title={u.is_active ? tc("enabled") : tc("disabled")}>
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label={`${t("col.active")}: ${label}`}
                            checked={u.is_active}
                            onChange={() => patchUser(u.id, { is_active: !u.is_active })}
                          />
                          <span className="track" />
                        </label>
                      </td>
                      <td className="row-actions">
                        <button type="button" className="btn small" onClick={() => resetPassword(u.id, label)}>
                          {tc("password")}
                        </button>
                        <button type="button" className="btn danger small" onClick={() => removeUser(u)}>
                          {tc("delete")}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
