// M0 UI: settings → save, ping, list playlists, sync one by name.
// Uses the global Tauri API (withGlobalTauri), so no bundler is needed.
// All server-provided strings are rendered via textContent, never HTML.

const invoke = window.__TAURI__.core.invoke;

const $ = (id) => document.getElementById(id);
const logEl = $("log");

function log(message, kind = "info") {
  const line = document.createElement("div");
  line.className = `log-line ${kind}`;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  logEl.prepend(line);
}

async function guarded(button, action) {
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    log(String(error), "error");
  } finally {
    button.disabled = false;
  }
}

function readSettings() {
  return {
    serverUrl: $("serverUrl").value.trim(),
    username: $("username").value.trim(),
    apiKey: $("apiKey").value.trim(),
    syncRoot: $("syncRoot").value.trim() || "~/Music/dtp-tunes",
    playlists: [],
  };
}

function fillSettings(config) {
  $("serverUrl").value = config.serverUrl ?? "";
  $("username").value = config.username ?? "";
  $("apiKey").value = config.apiKey ?? "";
  $("syncRoot").value = config.syncRoot ?? "~/Music/dtp-tunes";
}

$("settings").addEventListener("submit", (event) => {
  event.preventDefault();
  guarded($("save"), async () => {
    await invoke("save_config", { config: readSettings() });
    log("Settings saved.");
  });
});

$("test").addEventListener("click", () => {
  guarded($("test"), async () => {
    await invoke("save_config", { config: readSettings() });
    log(await invoke("ping"));
  });
});

$("refresh").addEventListener("click", () => {
  guarded($("refresh"), async () => {
    const playlists = await invoke("list_playlists");
    const rows = $("playlistRows");
    rows.replaceChildren();
    for (const playlist of playlists) {
      const tr = document.createElement("tr");

      const name = document.createElement("td");
      name.textContent = playlist.name;
      const count = document.createElement("td");
      count.textContent = String(playlist.songCount ?? "");
      const changed = document.createElement("td");
      changed.textContent = playlist.changed ?? "";

      const actions = document.createElement("td");
      const button = document.createElement("button");
      button.textContent = "Sync";
      button.addEventListener("click", () => {
        guarded(button, async () => {
          log(`Syncing "${playlist.name}" …`);
          const summary = await invoke("sync_playlist", { selector: playlist.name });
          log(`Done: ${JSON.stringify(summary)}`, "ok");
        });
      });
      actions.append(button);

      tr.append(name, count, changed, actions);
      rows.append(tr);
    }
    log(`Loaded ${playlists.length} playlist(s).`);
  });
});

window.addEventListener("DOMContentLoaded", async () => {
  try {
    fillSettings(await invoke("load_config"));
  } catch (error) {
    log(String(error), "error");
  }
});
