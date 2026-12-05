"use client";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? "";

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!(init?.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const response = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    ...init,
    headers,
  });

  if (!response.ok) {
    let message = response.statusText;
    try {
      const body = await response.json();
      message = detailMessage(body.detail, message);
    } catch {
      // no JSON body
    }
    throw new ApiError(response.status, message);
  }

  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

function detailMessage(detail: unknown, fallback: string): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0];
    if (typeof first === "string") return first;
    if (first && typeof first === "object" && "msg" in first) {
      return String((first as { msg: unknown }).msg);
    }
  }
  return fallback;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "POST", body: body !== undefined ? JSON.stringify(body) : undefined }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PATCH", body: body !== undefined ? JSON.stringify(body) : undefined }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: "PUT", body: body !== undefined ? JSON.stringify(body) : undefined }),
  delete: <T>(path: string) => request<T>(path, { method: "DELETE" }),
};

export async function uploadForm<T>(path: string, body: FormData): Promise<T> {
  return request<T>(path, { method: "POST", body });
}

export function uploadFormWithProgress<T>(
  path: string,
  body: FormData,
  onProgress: (loaded: number, total: number) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}${path}`);
    xhr.withCredentials = true;
    xhr.responseType = "json";
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as T);
        return;
      }
      const detail = xhr.response && typeof xhr.response === "object"
        ? (xhr.response as { detail?: unknown }).detail
        : undefined;
      reject(new ApiError(xhr.status, detailMessage(detail, xhr.statusText || "Upload failed")));
    });
    xhr.addEventListener("error", () => reject(new ApiError(0, "Upload failed: network error")));
    xhr.send(body);
  });
}

export function streamUrl(songId: string): string {
  return `${API_BASE}/api/stream/${songId}`;
}

export function songDownloadUrl(songId: string): string {
  return `${API_BASE}/api/download/${songId}`;
}

export function albumDownloadUrl(albumId: string): string {
  return `${API_BASE}/api/albums/${albumId}/download`;
}

export function playlistDownloadUrl(playlistId: string): string {
  return `${API_BASE}/api/playlists/${playlistId}/download`;
}

/**
 * Fetch a cookie-authenticated URL and save it as a local file via a
 * temporary blob object URL. A plain <a href> won't carry the session the
 * same way across origins, and the blob + download attribute forces the
 * browser's save dialog instead of inline playback.
 *
 * With onProgress, the body is streamed instead of buffered blindly: the
 * callback receives the received fraction (0..1) whenever Content-Length
 * is known (the zip endpoints set it), or null when it isn't, and 1 once
 * the body is complete.
 */
export async function downloadFile(
  url: string,
  filename: string,
  onProgress?: (fraction: number | null) => void,
): Promise<void> {
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok) {
    throw new ApiError(response.status, `Download failed: ${response.statusText}`);
  }
  let blob: Blob;
  if (onProgress && response.body) {
    const total = Number(response.headers.get("Content-Length"));
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      received += value.byteLength;
      onProgress(total > 0 ? Math.min(1, received / total) : null);
    }
    blob = new Blob(chunks, { type: response.headers.get("Content-Type") ?? "application/octet-stream" });
  } else {
    blob = await response.blob();
  }
  onProgress?.(1);
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Revoke after the click has been dispatched so the download survives.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

export function coverUrl(coverId: string | null | undefined, size = 300): string {
  if (!coverId) return "/cover-placeholder.svg";
  return `${API_BASE}/api/covers/${coverId}?size=${size}`;
}
