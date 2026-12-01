"use client";

import { use, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/useAuth";
import type { IngestJob } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

const CANCELLABLE = new Set(["queued", "downloading", "readyForReview"]);
const RETRYABLE = new Set(["failed", "cancelled"]);

export default function ReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { user } = useAuth();
  const router = useRouter();
  const [job, setJob] = useState<IngestJob | null>(null);
  const [tracks, setTracks] = useState<{ id: number; title: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (user?.role !== "admin") return;
    let stopped = false;
    const load = async () => {
      try {
        const data = await api.get<IngestJob>(`/api/admin/ingest/jobs/${id}`);
        if (!stopped) {
          setJob(data);
          setTracks((current) => current.length ? current : data.tracks);
        }
      } catch (err) { if (!stopped) setError(err instanceof ApiError ? err.message : "Could not load job"); }
    };
    void load();
    const timer = window.setInterval(load, 2000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [id, user?.role]);

  function move(index: number, direction: number) {
    const next = [...tracks];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setTracks(next);
  }

  async function jobAction(action: "cancel" | "retry") {
    setBusy(true); setError(null);
    try {
      const updated = await api.post<IngestJob>(`/api/admin/ingest/jobs/${id}/${action}`);
      setJob(updated);
      if (action === "cancel") router.push("/add-music/queue");
    } catch (err) { setError(err instanceof ApiError ? err.message : "Action failed"); }
    finally { setBusy(false); }
  }

  async function save() {
    setBusy(true); setError(null);
    try {
      await api.post(`/api/admin/ingest/jobs/${id}/save`, { tracks });
      router.push("/add-music/queue");
    } catch (err) { setError(err instanceof ApiError ? err.message : "Could not save tracks"); }
    finally { setBusy(false); }
  }

  if (user?.role !== "admin") return <p className="p-6 text-fg-secondary">Admin access required.</p>;
  const progress = job && job.total > 0 ? Math.min(100, Math.round((job.current / job.total) * 100)) : 0;
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 py-5 sm:p-6 pb-10 sm:pb-32">
      <div><h1 className="text-3xl font-bold text-fg-primary">Review tracks</h1><p className="text-sm text-fg-secondary">{job?.album.title || "Loading…"} · {job?.album.artist || "Unknown artist"}</p></div>
      {job?.status === "queued" && <p className="text-sm text-fg-secondary">Waiting for worker…</p>}
      {job?.status === "downloading" && <div className="flex flex-col gap-2">
        <div className="flex justify-between text-sm text-fg-secondary">
          <span>Downloading {job.current} of {job.total || "?"} tracks{job.currentTitle ? ` · ${job.currentTitle}` : ""}</span>
          <span>{progress}%</span>
        </div>
        <div
          role="progressbar"
          aria-label="Download progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
          className="h-2 overflow-hidden rounded-full bg-bg-elevated"
        >
          <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${progress}%` }} />
        </div>
      </div>}
      {job?.status === "failed" && <p className="text-sm text-danger">{job.error}</p>}
      {tracks.map((track, index) => <div key={track.id} className="flex items-center gap-2">
        <span className="w-8 text-sm text-fg-secondary">{index + 1}</span>
        <Input value={track.title} onChange={(event) => setTracks(tracks.map((item) => item.id === track.id ? { ...item, title: event.target.value } : item))} className="flex-1" />
        <Button variant="secondary" size="sm" onClick={() => move(index, -1)} disabled={index === 0}>↑</Button>
        <Button variant="secondary" size="sm" onClick={() => move(index, 1)} disabled={index === tracks.length - 1}>↓</Button>
      </div>)}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={save} disabled={busy || job?.status !== "readyForReview" || tracks.length === 0 || tracks.some((track) => !track.title.trim())}>{busy && job?.status === "readyForReview" ? "Saving…" : "Save to library"}</Button>
        {job && CANCELLABLE.has(job.status) && <Button variant="secondary" disabled={busy} onClick={() => void jobAction("cancel")}>Cancel download</Button>}
        {job && RETRYABLE.has(job.status) && <Button variant="secondary" disabled={busy} onClick={() => void jobAction("retry")}>Retry download</Button>}
        <Link href="/add-music/queue" className="text-sm text-accent hover:underline">Back to queue</Link>
      </div>
    </div>
  );
}
