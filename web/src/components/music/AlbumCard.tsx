"use client";

import { useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { Download, MoreVertical, Play } from "lucide-react";
import type { Album } from "@/lib/types";
import { albumDownloadUrl, coverUrl, downloadFile } from "@/lib/api";
import { Menu, MenuItem } from "@/components/ui/Menu";
import { useToast } from "@/components/ui/ToastProvider";

export function AlbumCard({ album }: { album: Album }) {
  const [downloading, setDownloading] = useState(false);
  const toast = useToast();

  async function handleDownload() {
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadFile(albumDownloadUrl(album.id), `${album.name}.zip`);
      toast.success("Album download started");
    } catch {
      toast.error("Failed to download album");
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div className="group relative">
      <Link
        href={`/album/${album.id}`}
        className="flex flex-col gap-3 rounded-xl bg-bg-elevated p-4 transition-colors duration-150 hover:bg-bg-elevated-2"
      >
        <div className="relative aspect-square overflow-hidden rounded-lg bg-bg-elevated-2 shadow-lg">
          <Image
            src={coverUrl(album.coverArtId, 300)}
            alt={album.name}
            fill
            sizes="200px"
            className="object-cover"
            unoptimized
          />
          <div className="absolute bottom-2 right-2 flex h-11 w-11 translate-y-2 items-center justify-center rounded-full bg-accent text-black opacity-0 shadow-xl transition-all duration-150 group-hover:translate-y-0 group-hover:opacity-100">
            <Play size={18} fill="black" />
          </div>
        </div>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-fg-primary">{album.name}</p>
          <p className="truncate text-xs text-fg-secondary">
            {album.year ? `${album.year} · ` : ""}
            {album.artistName ?? "Unknown Artist"}
          </p>
        </div>
      </Link>

      {/* Standard dropdown menu instead of a custom right-click popup.
          Hidden until hover on pointer devices, always visible on touch. */}
      <div className="absolute right-2 top-2 z-10 opacity-100 focus-within:opacity-100 group-focus-within:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within:opacity-100 [@media(hover:hover)]:group-hover:opacity-100">
        <Menu
          align="right"
          trigger={
            <button
              type="button"
              aria-label={`Options for ${album.name}`}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-bg-base/80 text-fg-secondary shadow-md backdrop-blur transition-colors hover:text-fg-primary"
            >
              <MoreVertical size={16} />
            </button>
          }
        >
          <MenuItem onClick={handleDownload} disabled={downloading}>
            <Download size={16} />
            {downloading ? "Downloading…" : "Download"}
          </MenuItem>
        </Menu>
      </div>
    </div>
  );
}
