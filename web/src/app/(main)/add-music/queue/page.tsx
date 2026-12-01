"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/useAuth";
import type { IngestJob } from "@/lib/types";
import { Button } from "@/components/ui/Button";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const CANCELLABLE = new Set(["staging", "queued", "downloading", "readyForReview"]);
const RETRYABLE = new Set(["failed", "cancelled"]);

function statusLabel(status: string) {
  switch (status) {
    case "readyForReview": return "Ready for review";
    case "queued": return "Waiting for worker";
    default: return status;
  }
}

export default function IngestQueuePage() {
  const { user } = useAuth();
  const [jobs, setJobs] = useState<IngestJob[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (user?.role !== "admin") return;
    let stopped = false;
    const load = async () => {
      try {
        const data = await api.get<{ jobs: IngestJob[] }>("/api/admin/ingest/jobs");
        if (!stopped) { setJobs(data.jobs); setError(null); }
      } catch (err) { if (!stopped) setError(err instanceof ApiError ? err.message : "Could not load jobs"); }
    };
    void load();
    const timer = window.setInterval(load, 2000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [user?.role]);

  async function action(path: string, method: "post" | "delete") {
    setBusy(true);
    try {
      if (method === "post") await api.post(path);
      else await api.delete(path);
      const data = await api.get<{ jobs: IngestJob[] }>("/api/admin/ingest/jobs");
      setJobs(data.jobs); setError(null);
    } catch (err) { setError(err instanceof ApiError ? err.message : "Action failed"); }
    finally { setBusy(false); }
  }

  function clearQueue() {
    if (!window.confirm("Clear all jobs from the queue? In-progress downloads will be cancelled.")) return;
    void action("/api/admin/ingest/jobs/clear", "post");
  }

  if (user?.role !== "admin") return <p className="p-6 text-fg-secondary">Admin access required.</p>;
  const hasTerminal = jobs.some((job) => TERMINAL.has(job.status));
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-5 px-4 py-5 sm:p-6 pb-10 sm:pb-32">
      <div className="flex items-center justify-between"><h1 className="text-3xl font-bold text-fg-primary">Music queue</h1><Link href="/add-music" className="text-sm text-accent hover:underline">New download</Link></div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {hasTerminal && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void action("/api/admin/ingest/jobs", "delete")}>Clear finished</Button>}
        {jobs.length > 0 && <Button variant="secondary" size="sm" disabled={busy} onClick={clearQueue}>Clear queue</Button>}
      </div>
      {jobs.length === 0 && <p className="text-fg-secondary">No download jobs yet.</p>}
      {jobs.map((job) => {
        const progress = job.total > 0 ? Math.min(100, Math.round((job.current / job.total) * 100)) : 0;
        return (
          <article key={job.id} className="rounded-xl border border-border-subtle bg-bg-elevated p-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="font-semibold text-fg-primary">{job.album.title || job.url}</h2>
                <p className="text-sm text-fg-secondary">{job.album.artist || "Unknown artist"}{job.album.year ? ` · ${job.album.year}` : ""} · {job.mode === "oneOff" ? "Review" : "Background"}</p>
              </div>
              <span className="text-sm text-accent">{statusLabel(job.status)}</span>
            </div>
            {(job.status === "queued" || job.status === "downloading" || job.status === "staging") && <div className="mt-3 flex flex-col gap-2">
              <div className="flex justify-between text-sm text-fg-secondary">
                <span>
                  {job.status === "queued" ? "Waiting for worker…"
                    : job.status === "staging" ? "Preparing download…"
                    : job.total > 0 ? `Downloading ${job.current} of ${job.total} tracks` : "Starting download…"}
                  {job.currentTitle ? ` · ${job.currentTitle}` : ""}
                </span>
                {job.status === "downloading" && job.total > 0 && <span>{progress}%</span>}
              </div>
              {job.status === "downloading" && <div
                role="progressbar"
                aria-label={`Download progress for ${job.album.title || job.url}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
                className="h-2 overflow-hidden rounded-full bg-bg-primary"
              >
                <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${progress}%` }} />
              </div>}
            </div>}
            {job.error && <p className="mt-2 text-sm text-danger">{job.error}</p>}
            {job.scanError && <p className="mt-2 text-sm text-danger">Saved, but scan failed: {job.scanError}</p>}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {job.status === "readyForReview" && <Link href={`/add-music/review/${job.id}`} className="text-sm font-semibold text-accent hover:underline">Review tracks</Link>}
              {job.status === "completed" && (job.albumId
                ? <Link href={`/album/${job.albumId}`} className="text-sm font-semibold text-accent hover:underline">Open album</Link>
                : <Link href={`/search?q=${encodeURIComponent([job.album.artist, job.album.title].filter(Boolean).join(" "))}`} className="text-sm font-semibold text-accent hover:underline">Find in library</Link>)}
              {job.status === "completed" && <span className="text-sm text-fg-secondary">Saved to library</span>}
              {CANCELLABLE.has(job.status) && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void action(`/api/admin/ingest/jobs/${job.id}/cancel`, "post")}>Cancel</Button>}
              {RETRYABLE.has(job.status) && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void action(`/api/admin/ingest/jobs/${job.id}/retry`, "post")}>Retry</Button>}
              {TERMINAL.has(job.status) && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void action(`/api/admin/ingest/jobs/${job.id}`, "delete")}>Remove</Button>}
            </div>
          </article>
        );
      })}
    </div>
  );
}
