function $(id) { return document.getElementById(id); }

async function bg(msg) {
  return await new Promise((res) => chrome.runtime.sendMessage(msg, res));
}

async function openPanelInActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return { ok: false, error: "No active tab" };

  return await new Promise((resolve) => {
    chrome.tabs.sendMessage(tab.id, { type: "OPEN_PANEL" }, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) {
        resolve({ ok: false, error: err.message });
        return;
      }
      resolve(resp || { ok: false, error: "No response from content script" });
    });
  });
}

function fmtWhen(ms) {
  if (!ms) return "none";
  return new Date(ms).toLocaleString();
}

async function updateStatus() {
  const data = await bg({ type: "GET_ALL" });
  const s = data.settings || {};
  const st = data.state || {};
  const count = Array.isArray(data.jobsCache) ? data.jobsCache.length : 0;

  $("status").textContent =
    `jobsCache: ${count}\n` +
    `updated: ${fmtWhen(data.jobsCacheUpdatedAt)}\n` +
    `unlockedUntil: ${fmtWhen(st.unlockedUntil)}\n` +
    `pausedUntil: ${fmtWhen(st.pausedUntil)}\n` +
    `appliedThisCycle: ${(st.appliedThisCycle || 0)} / ${(s.requiredJobs || 2)}\n` +
    `blockedSites: ${s.blockedSitesCsv || "youtube.com"}\n` +
    `maxJobAgeDays: ${s.maxJobAgeDays ?? 3}\n` +
    `sortMode: ${s.sortMode || "recent"}\n` +
    `countryMode: ${s.countryMode || "us"}\n`;
}

document.addEventListener("DOMContentLoaded", async () => {
  const data = await bg({ type: "GET_ALL" });
  const s = data.settings || {};

  $("blockedSites").value = s.blockedSitesCsv ?? "youtube.com";
  $("requiredJobs").value = s.requiredJobs ?? 2;
  $("unlockMinutes").value = s.unlockMinutes ?? 10;
  $("maxJobAgeDays").value = String(s.maxJobAgeDays ?? 3);
  $("sortMode").value = s.sortMode ?? "recent";
  $("countryMode").value = s.countryMode ?? "us";
  $("usStatesCsv").value = s.usStatesCsv ?? "";
  $("relevanceKeywordsCsv").value = s.relevanceKeywordsCsv ??
    "software, engineer, developer, backend, frontend, fullstack, full stack, data, ml, ai, intern, security, cloud, platform";

  $("save").onclick = async () => {
    const settings = {
      blockedSitesCsv: $("blockedSites").value,
      requiredJobs: Number($("requiredJobs").value) || 2,
      unlockMinutes: Number($("unlockMinutes").value) || 10,
      maxJobAgeDays: Number($("maxJobAgeDays").value) || 3,
      sortMode: $("sortMode").value || "recent",
      countryMode: $("countryMode").value || "us",
      usStatesCsv: $("usStatesCsv").value || "",
      relevanceKeywordsCsv: $("relevanceKeywordsCsv").value || ""
    };
    await bg({ type: "SET_SETTINGS", settings });
    await updateStatus();
  };

  $("refreshJobs").onclick = async () => {
    $("status").textContent = "Refreshing from GitHub…";
    await bg({ type: "REFRESH_JOBS" });
    await updateStatus();
  };

  $("openPanel").onclick = async () => {
    const res = await openPanelInActiveTab();
    if (!res?.ok) {
      $("status").textContent =
        `Open panel failed:\n` +
        `${res?.error || ""}\n\n` +
        `Fix: Reload the extension, then refresh the YouTube tab once.`;
      return;
    }
    window.close();
  };

  $("pause").onclick = async () => {
    await bg({ type: "PAUSE" });
    await updateStatus();
  };

  $("unpause").onclick = async () => {
    await bg({ type: "UNPAUSE" });
    await updateStatus();
  };

  $("creditLink").onclick = (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: "https://github.com/SimplifyJobs/Summer2026-Internships" });
  };

  await updateStatus();
});
