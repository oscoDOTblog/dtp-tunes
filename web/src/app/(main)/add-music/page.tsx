"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Link2, Upload } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/useAuth";
import type { IngestJob } from "@/lib/types";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

interface Metadata { title: string; artist: string; year: string; thumbnailUrl?: string | null; thumbnailBase64?: string | null }

const ACTIVE_ONE_OFF_JOB_KEY = "dtp-tunes-active-one-off-job";
const ACTIVE_JOB_STATUSES = new Set(["staging", "queued", "downloading"]);
const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);

/** Center-crop any image data URL to a square JPEG and return its base64 payload. */
function cropToSquare(dataUrl: string): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const size = Math.min(img.width, img.height);
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return resolve(null);
      ctx.drawImage(img, (img.width - size) / 2, (img.height - size) / 2, size, size, 0, 0, size, size);
      resolve(canvas.toDataURL("image/jpeg", 0.95).split(",")[1] ?? null);
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export default function AddMusicPage() {
  const { user } = useAuth();
  const router = useRouter();
  const [selectedMode, setSelectedMode] = useState<"link" | null>(null);
  const [metadataLoaded, setMetadataLoaded] = useState(false);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [year, setYear] = useState("");
  const [autoCover, setAutoCover] = useState<string | null>(null);
  const [cover, setCover] = useState<string | null>(null);
  const [coverPreview, setCoverPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<IngestJob | null>(null);

  // Resume following an active one-off download after a page reload or when
  // the user navigated away mid-download.
  useEffect(() => {
    if (user?.role !== "admin") return;
    let jobId = "";
    try { jobId = sessionStorage.getItem(ACTIVE_ONE_OFF_JOB_KEY) || ""; } catch { return; }
    if (!jobId) return;
    let stopped = false;
    const poll = async () => {
      try {
        const job = await api.get<IngestJob>(`/api/admin/ingest/jobs/${jobId}`);
        if (stopped) return;
        setActiveJob(job);
        if (job.status === "readyForReview") {
          try { sessionStorage.removeItem(ACTIVE_ONE_OFF_JOB_KEY); } catch { /* ignore */ }
          router.push(`/add-music/review/${jobId}`);
        } else if (TERMINAL_JOB_STATUSES.has(job.status)) {
          try { sessionStorage.removeItem(ACTIVE_ONE_OFF_JOB_KEY); } catch { /* ignore */ }
          setActiveJob(null);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          try { sessionStorage.removeItem(ACTIVE_ONE_OFF_JOB_KEY); } catch { /* ignore */ }
          setActiveJob(null);
        }
      }
    };
    void poll();
    const timer = window.setInterval(poll, 2000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [user?.role, router]);

  if (user?.role !== "admin") return <p className="p-6 text-fg-secondary">Admin access required.</p>;

  async function loadMetadata() {
    setBusy(true); setError(null); setMetadataLoaded(false);
    try {
      const data = await api.post<Metadata>("/api/admin/ingest/metadata", { url });
      setTitle(data.title); setArtist(data.artist); setYear(data.year);
      setCover(null);
      if (data.thumbnailBase64) {
        const cropped = await cropToSquare(`data:image/jpeg;base64,${data.thumbnailBase64}`);
        setAutoCover(cropped);
        setCoverPreview(cropped ? `data:image/jpeg;base64,${cropped}` : null);
      } else {
        setAutoCover(null);
        setCoverPreview(null);
      }
      setMetadataLoaded(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load metadata");
    } finally { setBusy(false); }
  }

  async function enqueue(mode: "oneOff" | "queue") {
    setBusy(true); setError(null);
    try {
      const job = await api.post<IngestJob>("/api/admin/ingest/jobs", {
        url, mode, album: { title, artist, year }, coverBase64: cover ?? autoCover,
      });
      if (mode === "oneOff") {
        try { sessionStorage.setItem(ACTIVE_ONE_OFF_JOB_KEY, job.id); } catch { /* storage unavailable */ }
        router.push(`/add-music/review/${job.id}`);
      } else {
        router.push("/add-music/queue");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not start download");
    } finally { setBusy(false); }
  }

  async function selectCover(file: File | undefined) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { setError("Cover must be smaller than 8 MiB"); return; }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("Cannot read cover"));
        reader.readAsDataURL(file);
      });
      const cropped = await cropToSquare(dataUrl);
      if (!cropped) throw new Error("Cannot process cover");
      setCover(cropped);
      setCoverPreview(`data:image/jpeg;base64,${cropped}`);
      setError(null);
    } catch {
      setError("Could not process that image. Try a different file.");
    }
  }

  function clearCustomCover() {
    setCover(null);
    setCoverPreview(autoCover ? `data:image/jpeg;base64,${autoCover}` : null);
  }

  function resetLinkDetails(nextUrl: string) {
    setUrl(nextUrl);
    setMetadataLoaded(false);
    setTitle("");
    setArtist("");
    setYear("");
    setAutoCover(null);
    setCover(null);
    setCoverPreview(null);
    setError(null);
  }

  function backToOptions() {
    resetLinkDetails("");
    setSelectedMode(null);
  }

  function submitForm() {
    if (busy) return;
    if (metadataLoaded) void enqueue("oneOff");
    else void loadMetadata();
  }

  const activeDownload = activeJob && ACTIVE_JOB_STATUSES.has(activeJob.status) ? activeJob : null;

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-5 sm:p-6 pb-10 sm:pb-32">
      <div className="flex items-center justify-between gap-3">
        <div><h1 className="text-3xl font-bold text-fg-primary">Add Music</h1><p className="text-sm text-fg-secondary">Download a track or playlist into your library.</p></div>
        <Link href="/add-music/queue" className="text-sm text-accent hover:underline">View queue</Link>
      </div>
      {activeDownload && <Link href={`/add-music/review/${activeDownload.id}`} className="flex items-center justify-between gap-3 rounded-xl border border-accent bg-bg-elevated p-4 transition-colors hover:bg-bg-hover">
        <div>
          <p className="font-semibold text-fg-primary">Download in progress</p>
          <p className="text-sm text-fg-secondary">
            {activeDownload.status === "queued" ? "Waiting for worker…"
              : activeDownload.total > 0 ? `Downloading ${activeDownload.current} / ${activeDownload.total} tracks`
              : "Starting download…"}
            {activeDownload.currentTitle ? ` · ${activeDownload.currentTitle}` : ""}
          </p>
        </div>
        <span className="text-sm font-semibold text-accent">View progress →</span>
      </Link>}
      {!selectedMode && <div className="grid gap-4 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => setSelectedMode("link")}
          className="group flex min-h-52 cursor-pointer flex-col items-start justify-between rounded-2xl border border-border-subtle bg-bg-elevated p-6 text-left transition-colors hover:border-accent hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-bg-primary text-accent"><Link2 aria-hidden="true" size={24} /></span>
          <span>
            <span className="block text-xl font-semibold text-fg-primary">Upload with Link</span>
            <span className="mt-2 block text-sm text-fg-secondary">Download music from YouTube, SoundCloud, or another supported URL.</span>
          </span>
        </button>
        <button
          type="button"
          onClick={() => router.push("/add-music/upload")}
          className="group flex min-h-52 cursor-pointer flex-col items-start justify-between rounded-2xl border border-border-subtle bg-bg-elevated p-6 text-left transition-colors hover:border-accent hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-bg-primary text-accent"><Upload aria-hidden="true" size={24} /></span>
          <span>
            <span className="block text-xl font-semibold text-fg-primary">Upload with Files</span>
            <span className="mt-2 block text-sm text-fg-secondary">Choose audio files from your device and add them directly to the library.</span>
          </span>
        </button>
      </div>}
      {selectedMode === "link" && <form onSubmit={(event) => { event.preventDefault(); submitForm(); }} className="flex flex-col gap-4">
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input value={url} onChange={(event) => resetLinkDetails(event.target.value)} placeholder="YouTube, SoundCloud, or other supported URL" className="flex-1" />
          <Button type="submit" variant="secondary" disabled={busy || !url.trim()}>{busy ? "Loading…" : "Load details"}</Button>
        </div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {metadataLoaded && <section className="flex flex-col gap-4 rounded-xl border border-border-subtle bg-bg-elevated p-5">
        <h2 className="text-lg font-semibold text-fg-primary">Review album details</h2>
        <div className="grid gap-5 sm:grid-cols-[10rem_1fr]">
          <div className="flex flex-col gap-2">
            <div className="aspect-square overflow-hidden rounded-lg border border-border-subtle bg-bg-primary">
              {coverPreview ? <img src={coverPreview} alt="Album cover preview" className="h-full w-full object-cover" /> : <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-secondary">No album cover selected</div>}
            </div>
            <label className="cursor-pointer">
              <span className="inline-flex h-10 items-center justify-center rounded-full border border-accent px-5 text-sm font-semibold text-accent transition-colors hover:bg-bg-hover">{cover || autoCover ? "Change cover" : "Choose cover"}</span>
              <input type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" onChange={(event) => { void selectCover(event.target.files?.[0]); event.target.value = ""; }} className="sr-only" />
            </label>
            {cover && <button type="button" onClick={clearCustomCover} className="cursor-pointer text-xs text-accent hover:underline">Use source thumbnail</button>}
            {cover && <p className="text-xs text-fg-secondary">Custom cover selected</p>}
          </div>
          <div className="flex flex-col gap-3">
            <label className="text-sm text-fg-secondary">Title<Input value={title} onChange={(event) => setTitle(event.target.value)} className="mt-1 w-full" /></label>
            <label className="text-sm text-fg-secondary">Artist<Input value={artist} onChange={(event) => setArtist(event.target.value)} className="mt-1 w-full" /></label>
            <label className="text-sm text-fg-secondary">Year<Input value={year} onChange={(event) => setYear(event.target.value)} className="mt-1 w-full" /></label>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || !url.trim()}>{busy ? "Working…" : "Download & review tracks"}</Button>
          <Button type="button" variant="secondary" onClick={() => void enqueue("queue")} disabled={busy || !url.trim()}>Add to background queue</Button>
        </div>
        </section>}
        <button type="button" onClick={backToOptions} className="w-fit cursor-pointer text-sm text-accent hover:underline">Back to upload options</button>
      </form>}
    </div>
  );
}
