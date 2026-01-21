// background.js (MV3 service worker)
// Source: SimplifyJobs/Summer2026-Internships
// Raw JSON: dev/.github/scripts/listings.json
// Credits: Pitt CSC & Simplify (repo maintained daily)

const DEFAULT = {
  settings: {
    // Gate behavior
    blockedSitesCsv: "youtube.com",
    requiredJobs: 2,
    unlockMinutes: 10,

    // Filtering + ranking
    maxJobAgeDays: 3, // 1/3/7/14
    sortMode: "recent", // "recent" | "relevant"
    countryMode: "us", // "any" | "us" | "ca"
    usStatesCsv: "", // optional: "IL,CA,NY"
    relevanceKeywordsCsv:
      "software, engineer, developer, backend, frontend, fullstack, full stack, data, ml, ai, intern, security, cloud, platform"
  },

  state: {
    completedJobsToday: 0,
    unlockedUntil: 0,
    pausedUntil: 0,
    lastResetDate: "",
    queueCursor: 0,
    appliedThisCycle: 0
  },

  appliedJobs: {}, // { [jobId]: { at:number } }

  // Memory-efficient "skip": store ONLY ids (no timestamps)
  hiddenJobIds: [], // string[]

  jobsCache: [],
  jobsCacheUpdatedAt: 0,

  sourceMeta: {
    sourceName: "SimplifyJobs Summer 2026 Internships",
    sourceUrl: "https://github.com/SimplifyJobs/Summer2026-Internships",
    dataUrl:
      "https://raw.githubusercontent.com/SimplifyJobs/Summer2026-Internships/dev/.github/scripts/listings.json",
    dataGeneratedAt: null
  }
};

function now() {
  return Date.now();
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function getSnapshot() {
  return new Promise((resolve) =>
    chrome.storage.local.get(
      [
        "settings",
        "state",
        "jobsCache",
        "jobsCacheUpdatedAt",
        "appliedJobs",
        "hiddenJobIds",
        "sourceMeta"
      ],
      resolve
    )
  );
}

async function setAll(obj) {
  return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
}

async function ensureDefaults() {
  const existing = await getSnapshot();
  const merged = {
    settings: { ...DEFAULT.settings, ...(existing.settings || {}) },
    state: { ...DEFAULT.state, ...(existing.state || {}) },
    appliedJobs: existing.appliedJobs || {},
    hiddenJobIds: Array.isArray(existing.hiddenJobIds) ? existing.hiddenJobIds : [],
    jobsCache: Array.isArray(existing.jobsCache) ? existing.jobsCache : [],
    jobsCacheUpdatedAt: existing.jobsCacheUpdatedAt || 0,
    sourceMeta: { ...DEFAULT.sourceMeta, ...(existing.sourceMeta || {}) }
  };
  await setAll(merged);
  return merged;
}

function safeLower(s) {
  return String(s || "").toLowerCase();
}

function parseDateMs(v) {
  if (!v) return null;
  if (typeof v === "number") return v > 10_000_000_000 ? v : v * 1000; // sec->ms guess
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function joinLocation(loc) {
  if (!loc) return "";
  if (typeof loc === "string") return loc.trim();
  if (Array.isArray(loc)) return loc.filter(Boolean).join(" | ");
  if (typeof loc === "object") {
    return (
      loc.location ||
      [loc.city, loc.state, loc.country].filter(Boolean).join(", ") ||
      ""
    );
  }
  return "";
}

// Best-effort location parsing for US/CA
function inferCountryAndState(item, locationText) {
  const loc = safeLower(locationText);

  const countryRaw =
    item.country || item.country_code || item.countryCode || item.nation || "";
  const country = safeLower(countryRaw);

  if (country.includes("us") || country.includes("united states"))
    return { country: "us", state: inferState(locationText) };
  if (country.includes("ca") || country.includes("canada"))
    return { country: "ca", state: "" };

  if (
    loc.includes("canada") ||
    loc.includes(" on") ||
    loc.includes(" toronto") ||
    loc.includes(" vancouver") ||
    loc.includes(" bc") ||
    loc.includes(" qc")
  ) {
    return { country: "ca", state: "" };
  }

  const st = inferState(locationText);
  if (st) return { country: "us", state: st };

  return { country: "", state: "" };
}

function inferState(locationText) {
  const s = String(locationText || "").toUpperCase();
  const m = s.match(
    /(?:,|\s)(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|IA|ID|IL|IN|KS|KY|LA|MA|MD|ME|MI|MN|MO|MS|MT|NC|ND|NE|NH|NJ|NM|NV|NY|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VA|VT|WA|WI|WV|WY)\b/
  );
  return m ? m[1] : "";
}

// Stable-enough id (same as your prior file)
function makeStableId(obj) {
  const key = [obj.applyUrl || "", obj.company || "", obj.title || "", obj.location || ""].join("|");
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return `job_${h.toString(16)}`;
}

function extractItems(json) {
  if (Array.isArray(json)) return json;
  if (json && typeof json === "object") {
    if (Array.isArray(json.listings)) return json.listings;
    if (Array.isArray(json.internships)) return json.internships;
    if (Array.isArray(json.data)) return json.data;
    for (const k of Object.keys(json)) if (Array.isArray(json[k])) return json[k];
  }
  return [];
}

function normalizeJob(item) {
  const company =
    item.company ||
    item.company_name ||
    item.companyName ||
    item.employer ||
    item.organization ||
    "";

  const title =
    item.title ||
    item.role ||
    item.position ||
    item.position_title ||
    item.job_title ||
    item.name ||
    "";

  const location = joinLocation(
    item.location || item.locations || item.location_name || item.city || ""
  );

  const applyUrl =
    item.apply_url ||
    item.application_url ||
    item.url ||
    item.job_url ||
    item.link ||
    "";

  const simplifyUrl = item.simplify_url || item.simplifyUrl || "";

  const postedAt =
    parseDateMs(item.date_posted) ||
    parseDateMs(item.posted_at) ||
    parseDateMs(item.postedAt) ||
    parseDateMs(item.created_at) ||
    parseDateMs(item.createdAt) ||
    parseDateMs(item.date) ||
    null;

  const updatedAt =
    parseDateMs(item.date_updated) ||
    parseDateMs(item.updated_at) ||
    parseDateMs(item.updatedAt) ||
    parseDateMs(item.last_updated) ||
    parseDateMs(item.lastUpdated) ||
    null;

  const tags = Array.isArray(item.tags)
    ? item.tags
    : Array.isArray(item.categories)
    ? item.categories
    : item.category
    ? [item.category]
    : [];

  const id = item.id || item._id || makeStableId({ company, title, location, applyUrl });
  const { country, state } = inferCountryAndState(item, location);

  return {
    id,
    company,
    title,
    location,
    country,
    state,
    applyUrl: applyUrl || simplifyUrl,
    tags,
    postedAt,
    updatedAt
  };
}

// Incremental refresh: only add new jobs, update existing ones
async function refreshJobsFromGithubIncremental() {
  const data = await ensureDefaults();
  const fetchedAt = now();

  let json;
  try {
    const url = DEFAULT.sourceMeta.dataUrl + `?v=${Date.now()}`;
    const resp = await fetch(url, { cache: "no-store" });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    json = await resp.json();
  } catch (e) {
    console.error("REFRESH_JOBS fetch failed:", e);
    return { ok: false, error: String(e?.message || e) };
  }

  const items = extractItems(json);
  let incoming = items.map(normalizeJob);
  incoming = incoming.filter((j) => j.company && j.title && j.applyUrl);

  const existing = Array.isArray(data.jobsCache) ? data.jobsCache : [];
  const byId = new Map(existing.map((j, i) => [j.id, i]));

  let added = 0;
  let updated = 0;

  // Update existing entries + add new ones
  for (const j of incoming) {
    const idx = byId.get(j.id);
    if (idx == null) {
      existing.push(j);
      byId.set(j.id, existing.length - 1);
      added++;
    } else {
      existing[idx] = { ...existing[idx], ...j };
      updated++;
    }
  }

  // Prune hidden ids that no longer exist in cache (keeps memory bounded)
  const idSet = new Set(existing.map((j) => j.id));
  const hiddenJobIds = (data.hiddenJobIds || []).filter((id) => idSet.has(id));

  const metaGenerated =
    parseDateMs(json?.generated_at) ||
    parseDateMs(json?.generatedAt) ||
    parseDateMs(json?.updated_at) ||
    null;

  await setAll({
    jobsCache: existing,
    jobsCacheUpdatedAt: fetchedAt,
    hiddenJobIds,
    sourceMeta: { ...DEFAULT.sourceMeta, dataGeneratedAt: metaGenerated }
  });

  console.log(`✅ Incremental refresh: +${added} new, ~${updated} updated, total ${existing.length}`);
  return { ok: true, added, updated, total: existing.length };
}

function computeUnlockedUntil(settings) {
  const mins = clamp(Number(settings.unlockMinutes) || 10, 1, 240);
  return now() + mins * 60 * 1000;
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureDefaults();
  await refreshJobsFromGithubIncremental();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureDefaults();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    const data = await ensureDefaults();
    const settings = data.settings;
    const state = data.state;
    const appliedJobs = data.appliedJobs || {};
    const hiddenJobIds = Array.isArray(data.hiddenJobIds) ? data.hiddenJobIds : [];

    try {
      switch (msg?.type) {
        case "GET_ALL": {
          sendResponse(await getSnapshot());
          return;
        }

        case "REFRESH_JOBS": {
          const r = await refreshJobsFromGithubIncremental();
          sendResponse(r);
          return;
        }

        case "SET_SETTINGS": {
          const next = { ...settings, ...(msg.settings || {}) };
          next.requiredJobs = clamp(Number(next.requiredJobs) || 2, 1, 999);
          next.unlockMinutes = clamp(Number(next.unlockMinutes) || 10, 1, 240);
          next.maxJobAgeDays = clamp(Number(next.maxJobAgeDays) || 3, 1, 365);

          await setAll({ settings: next });
          sendResponse({ ok: true, settings: next });
          return;
        }

        case "MARK_APPLIED": {
          const jobId = msg.jobId;
          if (jobId) appliedJobs[jobId] = { at: now() };

          state.appliedThisCycle = (state.appliedThisCycle || 0) + 1;
          const needed = clamp(Number(settings.requiredJobs) || 2, 1, 999);

          let unlockedNow = false;
          if (state.appliedThisCycle >= needed) {
            state.unlockedUntil = computeUnlockedUntil(settings);
            state.appliedThisCycle = 0;
            unlockedNow = true;
          }

          await setAll({ appliedJobs, state });

          sendResponse({
            ok: true,
            unlockedNow,
            appliedThisCycle: state.appliedThisCycle,
            unlockedUntil: state.unlockedUntil
          });
          return;
        }

        // Memory-efficient "skip": just store the jobId once
        case "HIDE_JOB": {
          const jobId = msg.jobId;
          if (jobId && !hiddenJobIds.includes(jobId)) hiddenJobIds.push(jobId);
          await setAll({ hiddenJobIds });
          sendResponse({ ok: true });
          return;
        }

        case "CLEAR_HIDDEN": {
          await setAll({ hiddenJobIds: [] });
          sendResponse({ ok: true });
          return;
        }

        case "PAUSE": {
          state.pausedUntil = now() + 24 * 60 * 60 * 1000;
          await setAll({ state });
          sendResponse({ ok: true, pausedUntil: state.pausedUntil });
          return;
        }

        case "UNPAUSE": {
          state.pausedUntil = 0;
          await setAll({ state });
          sendResponse({ ok: true });
          return;
        }

        default: {
          sendResponse({ ok: false, error: "unknown_message_type" });
          return;
        }
      }
    } catch (e) {
      console.error("background handler error:", e);
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();

  return true;
});
