"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";

/**
 * "Source files" of the Source Data page: the uploaded files (CSV), each with the
 * cube it feeds, the size of the last import and its actions (column mapping,
 * delete). Data loaded from an API is not a file: it is listed with its source
 * application on the other tab.
 */

export type SourceFileRow = {
  id: string;
  name: string;
  cubeId?: string;
  cubeLabel?: string;
  rows: number;
  columns: number;
  importedAt: string;
  importedBy?: string;
};

export function SourceFiles({ files, admin }: { files: SourceFileRow[]; admin: boolean }) {
  const router = useRouter();
  const t = useTranslations("workspace");
  const common = useTranslations("common");
  const format = useFormatter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function remove(file: SourceFileRow) {
    if (!file.cubeId) return;
    if (!window.confirm(t("deleteFile", { file: file.name, cube: file.cubeLabel ?? file.cubeId }))) return;
    setBusy(file.id);
    setError(null);
    try {
      const res = await fetch(`/api/data/cubes/${file.cubeId}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(data?.error ?? t("failed"));
      } else router.refresh();
    } catch {
      setError(t("networkError"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="section-head">
        <h2>
          {t("files")} <span className="count">{files.length}</span>
        </h2>
        {admin && (
          <div className="section-actions">
            <Link className="btn primary" href="/data/new">
              + {t("addFile")}
            </Link>
          </div>
        )}
      </div>
      <div className="table-card">
        {error && (
          <p className="rb-state err" role="alert">
            {error}
          </p>
        )}
        {files.length === 0 ? (
          <p className="empty">{t(admin ? "emptyFilesAdmin" : "emptyFiles")}</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table sd-stack">
              <thead>
                <tr>
                  <th>{t("file")}</th>
                  <th>Cube</th>
                  <th className="n">{t("rows")}</th>
                  <th className="n">{t("columns")}</th>
                  <th>{t("importDate")}</th>
                  <th className="row-actions" aria-label={t("actions")} />
                </tr>
              </thead>
              <tbody>
                {files.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <span className="sd-src-name">
                        <b>{f.name}</b>
                        <span className="pill-tag">CSV</span>
                      </span>
                    </td>
                    <td data-label={t("cube")}>{f.cubeLabel ?? "–"}</td>
                    <td data-label={t("rows")} className="n">{format.number(f.rows)}</td>
                    <td data-label={t("columns")} className="n">{format.number(f.columns)}</td>
                    <td data-label={t("importDate")}>
                      {f.importedAt}
                      {f.importedBy ? ` · ${f.importedBy}` : ""}
                    </td>
                    <td className="row-actions">
                      {f.cubeId && (
                        <Link className="btn small" href={`/data/${f.cubeId}`}>
                          {t(admin ? "editMapping" : "openMapping")}
                        </Link>
                      )}
                      {admin && f.cubeId && (
                        <button type="button" className="btn small danger" disabled={busy === f.id} onClick={() => void remove(f)}>
                          {common("delete")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
