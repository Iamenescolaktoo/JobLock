/**
 * JobGate content script (runs on all pages).
 * - Gate overlay on blocked sites when locked.
 * - "Open Job Panel" always forces UI open.
 * - Pause any playing video when overlay opens.
 * - Skip = hide/delete job from this user's list (no timestamps, no "reappear" toast).
 */

function el(tag, attrs = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "style") Object.assign(n.style, v);
    else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const c of kids) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  return n;
}

function bg(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

function pauseAllMedia() {
  const vids = document.querySelectorAll("video");
  vids.forEach((v) => {
    try {
      if (!v.paused) v.pause();
    } catch {}
  });
}

function parseCsvHosts(csv) {
  return (csv || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((t) => t.replace(/^https?:\/\//, "").replace(/\/.*$/, ""));
}

function hostMatches(host, token) {
  if (!host || !token) return false;
  const h = host.toLowerCase();
  const t = token.toLowerCase();

  if (t.startsWith("*.")) {
    const base = t.slice(2);
    return h === base || h.endsWith("." + base);
  }
  return h === t || h.endsWith("." + t);
}

function formatDateLabel(ms) {
  if (!ms || typeof ms !== "number") return "Date unknown";
  const d = new Date(ms);
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();

  const opts = { year: "numeric", month: "short", day: "numeric" };
  const base = d.toLocaleDateString(undefined, opts);
  return sameDay ? `${base} (today)` : base;
}

function parseKeywords(csv) {
  return (csv || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function relevanceScore(job, keywords) {
  if (!keywords.length) return 0;
  const hay = [
    job.title || "",
    job.company || "",
    job.location || "",
    ...(Array.isArray(job.tags) ? job.tags : [])
  ]
    .join(" ")
    .toLowerCase();

  let score = 0;
  for (const kw of keywords) {
    if (!kw) continue;
    if ((job.title || "").toLowerCase().includes(kw)) score += 2;
    else if (hay.includes(kw)) score += 1;
  }
  return score;
}

function computeRemaining(data) {
  const settings = data.settings || {};
  const jobs = Array.isArray(data.jobsCache) ? data.jobsCache : [];
  const applied = data.appliedJobs || {};
  const hiddenSet = new Set(Array.isArray(data.hiddenJobIds) ? data.hiddenJobIds : []);

  const maxAgeDays = Math.max(1, Number(settings.maxJobAgeDays ?? 3));
  const countryMode = settings.countryMode || "us";
  const states = (settings.usStatesCsv || "")
    .split(",")
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

  const sortMode = settings.sortMode || "recent";
  const keywords = parseKeywords(settings.relevanceKeywordsCsv || "");
  const nowMs = Date.now();

  const filtered = [];
  for (const j of jobs) {
    if (!j?.id) continue;
    if (applied[j.id]) continue;
    if (hiddenSet.has(j.id)) continue;

    const best = j.bestDate || j.updatedAt || j.postedAt || null;
    if (!best) continue;

    const ageDays = Math.floor((nowMs - best) / (1000 * 60 * 60 * 24));
    if (ageDays > maxAgeDays) continue;

    if (countryMode === "us") {
      if (j.country && j.country !== "us" && !j.state) continue;
      if (!j.country && !j.state) continue;
    } else if (countryMode === "ca") {
      if (j.country !== "ca") continue;
    }

    if (states.length) {
      if (!j.state || !states.includes(j.state)) continue;
    }

    const score = relevanceScore(j, keywords);
    filtered.push({ ...j, _score: score, _best: best });
  }

  if (sortMode === "relevance") {
    filtered.sort((a, b) => (b._score - a._score) || (b._best - a._best));
  } else {
    filtered.sort((a, b) => b._best - a._best);
  }

  return filtered;
}

let overlay = null;
let panel = null;

function removeUI() {
  if (overlay) overlay.remove();
  if (panel) panel.remove();
  overlay = null;
  panel = null;
  document.documentElement.style.overflow = "";
}

function buildFooter(data) {
  const updated = data.jobsCacheUpdatedAt ? new Date(data.jobsCacheUpdatedAt) : null;
  const updatedLabel = updated ? updated.toLocaleString() : "unknown";

  const link = el(
    "a",
    {
      href: "https://github.com/SimplifyJobs/Summer2026-Internships",
      target: "_blank",
      rel: "noreferrer",
      style: { color: "#0b57d0", textDecoration: "none", fontWeight: "900" }
    },
    ["SimplifyJobs Summer 2026 Internships"]
  );

  return el(
    "div",
    {
      style: {
        display: "flex",
        justifyContent: "space-between",
        gap: "12px",
        marginTop: "12px",
        fontSize: "12px",
        opacity: ".75",
        alignItems: "center",
        flexWrap: "wrap"
      }
    },
    [el("div", {}, ["Data source: ", link, " (Pitt CSC & Simplify)."]), el("div", {}, ["Updated: ", updatedLabel])]
  );
}

function buildPanel(data) {
  const settings = data.settings || {};
  const state = data.state || {};
  const applied = data.appliedJobs || {};

  const nowMs = Date.now();
  const paused = state.pausedUntil && nowMs < state.pausedUntil;
  const unlocked = state.unlockedUntil && nowMs < state.unlockedUntil;

  const remaining = computeRemaining(data);
  let idx = 0;

  const btnBase = {
    padding: "10px 14px",
    borderRadius: "12px",
    fontWeight: "900",
    cursor: "pointer",
    border: "1px solid #ddd",
    background: "#f3f3f3",
    minWidth: "110px"
  };

  const wrap = el("div", {
    style: {
      position: "fixed",
      left: "50%",
      top: "16%",
      transform: "translateX(-50%)",
      width: "min(980px,94vw)",
      background: "white",
      borderRadius: "18px",
      boxShadow: "0 18px 70px rgba(0,0,0,.55)",
      padding: "16px",
      zIndex: "2147483647",
      fontFamily: "system-ui,-apple-system,Segoe UI,Roboto,sans-serif"
    }
  });

  const need = Math.max(0, (settings.requiredJobs || 2) - (state.appliedThisCycle || 0));
  const titleLine = paused
    ? "Paused (panel still open)."
    : unlocked
    ? "Unlocked (timer running)."
    : `Locked (apply ${need} to unlock).`;

  const headerRow = el("div", { style: { display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "flex-start" } });

  const left = el("div", {}, [
    el("div", { style: { fontWeight: "950", fontSize: "18px" } }, ["JobGate"]),
    el("div", { style: { fontSize: "12px", opacity: ".7" } }, [titleLine]),
    el("div", { style: { fontSize: "12px", opacity: ".6", marginTop: "2px" } }, [
      `total:${(data.jobsCache || []).length} matching:${remaining.length} applied:${Object.keys(applied).length}`
    ])
  ]);

  const right = el("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" } });

  const refreshBtn = el("button", {
    style: { ...btnBase, minWidth: "auto" },
    onclick: async () => {
      await bg({ type: "REFRESH_JOBS" });
      const fresh = await bg({ type: "GET_ALL" });
      removeUI();
      showUI(fresh);
    }
  }, ["Refresh Jobs"]);

  right.appendChild(refreshBtn);
  headerRow.appendChild(left);
  headerRow.appendChild(right);

  const body = el("div", { style: { marginTop: "14px" } });

  function renderJob() {
    body.innerHTML = "";

    if (!remaining.length) {
      body.appendChild(
        el("div", { style: { padding: "14px", opacity: ".85" } }, [
          "No jobs match your filters (or the source provides no dates for them). Try widening 'posted within' or switching Country to Any."
        ])
      );
      return;
    }

    idx = Math.max(0, Math.min(idx, remaining.length - 1));
    const j = remaining[idx];

    const bestDate = j.bestDate || j.updatedAt || j.postedAt || null;
    const dateLabel = formatDateLabel(bestDate);

    const card = el("div", {
      style: {
        border: "1px solid #eee",
        borderRadius: "16px",
        padding: "14px",
        display: "inline-block",
        maxWidth: "860px"
      }
    });

    card.appendChild(
      el("div", { style: { fontSize: "12px", opacity: "0.75" } }, [
        `${idx + 1} / ${remaining.length} • ${dateLabel}`
      ])
    );

    card.appendChild(
      el("div", { style: { fontWeight: "950", fontSize: "18px", marginTop: "6px" } }, [
        j.title || "(No title)"
      ])
    );

    card.appendChild(
      el("div", { style: { fontSize: "13px", opacity: "0.85", marginTop: "4px" } }, [
        `${j.company || ""}${j.location ? " • " + j.location : ""}`
      ])
    );

    const actionRow = el("div", {
      style: { display: "flex", gap: "10px", marginTop: "12px", flexWrap: "wrap" }
    });

    const openBtn = el("a", {
      href: j.applyUrl || "#",
      target: "_blank",
      rel: "noreferrer",
      style: {
        padding: "10px 14px",
        borderRadius: "12px",
        fontWeight: "900",
        cursor: "pointer",
        border: "1px solid #ddd",
        background: "#f3f3f3",
        textDecoration: "none",
        color: "black",
        minWidth: "110px",
        textAlign: "center",
        display: "inline-flex",
        justifyContent: "center",
        alignItems: "center"
      }
    }, ["Open"]);

    const appliedBtn = el("button", {
      style: {
        padding: "10px 14px",
        borderRadius: "12px",
        fontWeight: "900",
        cursor: "pointer",
        border: "none",
        background: "#2ecc71",
        color: "white",
        minWidth: "110px"
      },
      onclick: async () => {
        const r = await bg({ type: "MARK_APPLIED", jobId: j.id });
        const fresh = await bg({ type: "GET_ALL" });

        const st = fresh.state || {};
        const s = fresh.settings || {};
        const now = Date.now();
        const unlockedNow = r?.unlockedNow || (st.unlockedUntil && now < st.unlockedUntil);

        if (unlockedNow) {
          removeUI();
          return;
        }

        removeUI();
        showUI(fresh);
      }
    }, ["Applied"]);

    // Skip = hide/delete from this user's list (no timestamps, no reappear toast)
    const skipBtn = el("button", {
      style: {
        ...btnBase,
        background: "#333",
        color: "white",
        border: "none"
      },
      onclick: async () => {
        await bg({ type: "HIDE_JOB", jobId: j.id });

        // Remove from current in-memory list instantly (no full reload)
        remaining.splice(idx, 1);
        if (idx >= remaining.length) idx = Math.max(0, remaining.length - 1);
        renderJob();
      }
    }, ["Skip"]);

    const nextBtn = el("button", {
      style: { ...btnBase },
      onclick: () => {
        idx = Math.min(idx + 1, remaining.length - 1);
        renderJob();
      }
    }, ["Next"]);

    actionRow.appendChild(openBtn);
    actionRow.appendChild(appliedBtn);
    actionRow.appendChild(skipBtn);
    actionRow.appendChild(nextBtn);

    card.appendChild(actionRow);
    body.appendChild(card);
  }

  renderJob();

  wrap.appendChild(headerRow);
  wrap.appendChild(body);
  wrap.appendChild(buildFooter(data));

  return wrap;
}

async function showUI(data) {
  removeUI();
  pauseAllMedia();

  overlay = el("div", {
    style: {
      position: "fixed",
      inset: "0",
      background: "rgba(0,0,0,.90)",
      zIndex: "2147483646"
    }
  });

  panel = buildPanel(data);

  document.body.appendChild(overlay);
  document.body.appendChild(panel);
  document.documentElement.style.overflow = "hidden";
}

let recheckTimer = null;

function scheduleNextRecheck(data) {
  const st = data?.state || {};
  const now = Date.now();
  const candidates = [st.unlockedUntil, st.pausedUntil].filter((t) => typeof t === "number" && t > now);
  const next = candidates.length ? Math.min(...candidates) : null;

  if (recheckTimer) clearTimeout(recheckTimer);
  recheckTimer = null;

  if (next) {
    const ms = Math.max(250, next - now + 250);
    recheckTimer = setTimeout(() => enforceGate().catch(() => {}), ms);
  }
}

async function enforceGate() {
  const data = await bg({ type: "GET_ALL" });
  const s = data.settings || {};
  const st = data.state || {};
  const nowMs = Date.now();

  const paused = st.pausedUntil && nowMs < st.pausedUntil;
  const unlocked = st.unlockedUntil && nowMs < st.unlockedUntil;

  const tokens = parseCsvHosts(s.blockedSitesCsv || "youtube.com");
  const host = location.hostname.toLowerCase();
  const shouldBlock = tokens.some((t) => hostMatches(host, t));

  scheduleNextRecheck(data);

  if (!shouldBlock) {
    removeUI();
    return;
  }

  if (paused || unlocked) {
    removeUI();
    return;
  }

  await showUI(data);
}

// Popup forces panel open (even if paused/unlocked)
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === "OPEN_PANEL") {
      const data = await bg({ type: "GET_ALL" });
      await showUI(data);
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false });
  })();
  return true;
});

// React instantly when storage changes
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const keys = Object.keys(changes || {});
  const relevant = ["state", "settings", "jobsCache", "appliedJobs", "hiddenJobIds", "jobsCacheUpdatedAt"];
  if (!keys.some((k) => relevant.includes(k))) return;
  enforceGate().catch(() => {});
});

// initial run
enforceGate().catch(() => {});
