"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const policy = require("../platform-policy");
const { validate, isPending } = require("../schedule-policy");
const LOOKUP_VERSION = 9;
const delay = require("node:timers/promises").setTimeout;
const ENDPOINT = "https://apis.justwatch.com/graphql";
const SEASONS = `seasons { id content(country: $country, language: $language) { seasonNumber title }
  offers(country: $country, platform: WEB, filter: $offerFilter) { package { clearName shortName technicalName } standardWebURL monetizationType }
}`;
const SEARCH = `query GetSearch($filter: TitleFilter!, $country: Country!, $language: Language!, $first: Int!, $offerFilter: OfferFilter!) {
  popularTitles(country: $country, filter: $filter, first: $first, sortBy: POPULAR, sortRandomSeed: 0) {
    edges { node { id objectType content(country: $country, language: $language) { title originalTitle originalReleaseYear }
      offers(country: $country, platform: WEB, filter: $offerFilter) { package { clearName shortName technicalName } standardWebURL monetizationType }
      ... on Show { ${SEASONS} }
    } }
  }
}`;
const BY_ID = `query GetKnownTitle($id: ID!, $country: Country!, $language: Language!, $offerFilter: OfferFilter!) {
  node(id: $id) {
    ... on Show { id objectType content(country: $country, language: $language) { title originalTitle originalReleaseYear }
      offers(country: $country, platform: WEB, filter: $offerFilter) { package { clearName shortName technicalName } standardWebURL monetizationType }
      ${SEASONS} }
    ... on Movie { id objectType content(country: $country, language: $language) { title originalTitle originalReleaseYear }
      offers(country: $country, platform: WEB, filter: $offerFilter) { package { clearName shortName technicalName } standardWebURL monetizationType } }
  }
}`;
const NEGATIVE_RETRY_MS = 3 * 3600000;
// Individual removals still need confirmation; losing over half of a sample of
// verified shows at once signals an outage even after that retry interval.
// The sample is what a pass actually consulted, so it must fit in one batch.
const MIN_VERIFIED_SAMPLE = 6;
const MAX_VERIFIED_LOSS_RATIO = 0.5;
// Each pass consults only the oldest records; the rest wait for the next cron.
const MAX_LOOKUPS_PER_RUN = 15;
const REQUEST_GAP_MS = 3000;
const REQUEST_TIMEOUT_MS = 15000;
const LOOKUP_TIMEOUT_MS = 120000;
// Within a pass a throttled request is retried after 10, 20 and 40 s. If it is
// still blocked the pass stops and the pause doubles from one run to the next.
const BACKOFF_BASE_MS = 10000;
const BACKOFF_RETRIES = 3;
const MAX_INLINE_WAIT_MS = 60000;
const COOLDOWN_BASE_MS = 3600000;
const COOLDOWN_MAX_MS = 12 * 3600000;
const MAX_CONSECUTIVE_ERRORS = 3;
// Short outages only warn. A longer one fails the job, at most once a day.
const OUTAGE_ALERT_MS = 7 * 86400000;
const OUTAGE_REMINDER_MS = 86400000;
const isThrottled = status => status === 429 || status === 403;
function inputSignature(item) {
  return JSON.stringify([item.anilistFormat || item.format || "SHOW", item.anilistYear || null,
    [...new Set([item.title, item.anilistTitle, ...(item.titles || [])].filter(Boolean))].sort()]);
}

function detectSeason(item) {
  const numbers = new Set();
  const ordinals = { first: 1, second: 2, third: 3, fourth: 4 };
  const romans = { ii: 2, iii: 3, iv: 4, v: 5 };
  for (const alias of [item.title, item.anilistTitle, ...(item.titles || [])].filter(Boolean)) {
    const title = String(alias).normalize("NFKC").toLowerCase();
    for (const match of title.matchAll(/\b([1-9]\d{0,2})(?:st|nd|rd|th)\s+season\b|\bseason\s*([1-9]\d{0,2})\b|\b([1-9]\d{0,2})\s*[ªa]\s+temporada\b|\b(first|second|third|fourth)\s+season\b/g)) {
      numbers.add(match[4] ? ordinals[match[4]] : Number(match[1] || match[2] || match[3]));
    }
    const roman = title.match(/\b(ii|iii|iv|v)\s*$/);
    if (roman) numbers.add(romans[roman[1]]);
  }
  // A bare final digit is not evidence: it is usable only when another alias
  // already establishes the same season explicitly. It cannot resolve a conflict.
  return numbers.size === 1 ? [...numbers][0] : null;
}

function seasonOffers(node, requested) {
  const season = node.seasons?.find(entry => entry.content?.seasonNumber === (requested || 1));
  if (requested >= 2) return { offers: policy.allowedOffers(season || {}), season: requested };
  const offers = policy.allowedOffers(season || {});
  return offers.length ? { offers, season: 1 } : { offers: policy.allowedOffers(node), season: null };
}

function providerError(response) {
  const error = new Error(`JustWatch HTTP ${response.status}`);
  error.status = response.status;
  const value = response.headers.get("retry-after");
  const seconds = value && /^\d+$/.test(value) ? Number(value) : null;
  const duration = seconds !== null ? seconds * 1000 : Math.max(0, Date.parse(value || "") - Date.now());
  error.retryAfterMs = Number.isFinite(duration) ? Math.min(duration, 24 * 3600000) : 0;
  return error;
}

// Spaces every request and retries JustWatch throttling with exponential backoff.
function createThrottledFetch({ fetchImpl = fetch, sleep = delay, deadline = Infinity, gapMs = REQUEST_GAP_MS } = {}) {
  let nextRequestAt = 0;
  return async (url, options) => {
    for (let attempt = 0; ; attempt++) {
      const start = Math.max(Date.now(), nextRequestAt);
      nextRequestAt = start + gapMs + Math.random() * gapMs / 3;
      if (start > Date.now()) await sleep(start - Date.now(), undefined, { signal: options.signal });
      const signals = [options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)].filter(Boolean);
      const response = await fetchImpl(url, { ...options, signal: AbortSignal.any(signals) });
      if (url !== ENDPOINT || response.status !== 429 || attempt >= BACKOFF_RETRIES) return response;
      const wait = Math.max(providerError(response).retryAfterMs, BACKOFF_BASE_MS * 2 ** attempt) + Math.random() * 1000;
      if (wait > MAX_INLINE_WAIT_MS || Date.now() + wait >= deadline) return response;
      console.warn(`JustWatch limita las consultas: nuevo intento en ${Math.round(wait / 1000)} s.`);
      await sleep(wait, undefined, { signal: options.signal });
    }
  };
}

async function lookupKnownTitle(item, country, { previous, knownId, fetchImpl = fetch, signal, season: requested = detectSeason(item) } = {}) {
  // An id found with older matching rules may be the wrong series: match it again.
  const id = previous?.justwatchId && previous.lookupVersion === LOOKUP_VERSION && ["verified", "no-offers"].includes(previous.status) ? previous.justwatchId : knownId;
  if (!id) return null;
  const response = await fetchImpl(ENDPOINT, { method: "POST", signal: signal || AbortSignal.timeout(15000),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ operationName: "GetKnownTitle", query: BY_ID, variables: {
      id, country: country.code, language: country.lang,
      offerFilter: { bestOnly: false, monetizationTypes: ["FLATRATE", "FREE", "ADS"] }
    } })
  });
  if (!response.ok) throw providerError(response);
  const json = await response.json();
  if (json.errors?.length || !json.data || !("node" in json.data)) throw new Error("Respuesta de JustWatch inválida");
  const node = json.data.node;
  if (!node) return null;
  const type = String(item.anilistFormat || item.format).toUpperCase() === "MOVIE" ? "MOVIE" : "SHOW";
  if (node.id !== id || node.objectType !== type || !Array.isArray(node.offers)) throw new Error("Identidad de JustWatch incoherente");
  const { offers, season } = seasonOffers(node, requested);
  return { status: offers.length ? "verified" : "no-offers", offers, justwatchId: node.id,
    matchedTitle: node.content?.title || previous?.matchedTitle, aliases: previous?.aliases || [], season };
}

async function lookupJustWatch(item, country, { fetchImpl = fetch, signal, season: requested = detectSeason(item) } = {}) {
  const titles = policy.searchTitles(item);
  const languages = [...new Set([country.lang, "en"])];
  const attempts = titles.flatMap(searchQuery => languages.map(language => ({ searchQuery, language })));
  for (const { searchQuery, language } of attempts) {
    const response = await fetchImpl(ENDPOINT, { method: "POST", signal: signal || AbortSignal.timeout(15000),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ operationName: "GetSearch", query: SEARCH, variables: {
        first: 20, country: country.code, language,
        filter: { searchQuery, objectTypes: [String(item.anilistFormat || item.format).toUpperCase() === "MOVIE" ? "MOVIE" : "SHOW"] },
        offerFilter: { bestOnly: false, monetizationTypes: ["FLATRATE", "FREE", "ADS"] }
      } })
    });
    if (!response.ok) throw providerError(response);
    const json = await response.json();
    if (json.errors?.length || !Array.isArray(json.data?.popularTitles?.edges)) throw new Error("Respuesta de JustWatch inválida");
    const nodes = json.data.popularTitles.edges.map(edge => edge.node).filter(Boolean);
    const node = policy.findMatch(item, nodes);
    if (!node) continue;
    const { offers, season } = seasonOffers(node, requested);
    return { status: offers.length ? "verified" : "no-offers", offers, justwatchId: node.id, matchedTitle: node.content.title, season };
  }
  return { status: "not-found", offers: [], season: requested };
}

async function resolveTitleAliases(item, { fetchImpl = fetch, signal } = {}) {
  const query = `query ResolveStreamingTitle($id: Int, $search: String) {
    Media(id: $id, search: $search, type: ANIME) {
      id title { romaji english native } synonyms
      externalLinks { site url type } streamingEpisodes { site url }
    }
  }`;
  const id = Number(item.anilistId) || null;
  const response = await fetchImpl("https://graphql.anilist.co", {
    method: "POST", signal: signal || AbortSignal.timeout(15000),
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, variables: id ? { id } : { search: item.title } })
  });
  // AniList answers 404 when a search has no result: that is not a provider failure.
  if (response.status === 404) return null;
  if (!response.ok) {
    const error = new Error(`AniList HTTP ${response.status} al resolver nombres`);
    error.provider = "AniList"; error.status = response.status; throw error;
  }
  const json = await response.json();
  if (json.errors?.some(error => error.status !== 404)) throw new Error("No se pudieron consultar los nombres de AniList");
  const media = json.data?.Media;
  if (!media) return null;
  const titles = [...new Set([media.title?.english, media.title?.romaji, media.title?.native, ...(media.synonyms || [])].filter(Boolean))];
  const normalize = value => String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const expected = [item.title, item.anilistTitle, ...(item.titles || [])].filter(Boolean).map(normalize);
  if (id ? Number(media.id) !== id : !titles.some(title => expected.includes(normalize(title)))) return null;
  return { english: media.title?.english, titles, anilistOffers: policy.anilistOffers(media) };
}

async function lookupAvailability(item, country, options = {}) {
  // Cached search aliases also contain JustWatch's parent title. Only the input
  // item (and aliases resolved from its AniList identity) can identify its season.
  const seasonItem = options.seasonItem || item;
  options = { ...options, season: detectSeason(seasonItem) };
  const known = await lookupKnownTitle(item, country, options);
  let direct = known || await lookupJustWatch(item, country, options);
  // Without offers an old id cannot show a wrong platform: keep watching it if the search finds nothing.
  if (direct.status === "not-found" && options.previous?.status === "no-offers" && options.previous.justwatchId) {
    direct = await lookupKnownTitle(item, country, { ...options, previous: { ...options.previous, lookupVersion: LOOKUP_VERSION } }) || direct;
  }
  const needsOffers = direct.status === "no-offers" && !item.anilistOffers?.length;
  if (direct.status !== "not-found" && !needsOffers) return direct;
  const key = policy.seriesKey(item);
  const aliasCache = options.aliasCache || new Map();
  if (needsOffers && options.aliasState?.unavailable) return direct;
  if (options.aliasState?.unavailable) { const error = new Error("Resolución de nombres temporalmente no disponible"); error.provider = "AniList"; throw error; }
  if (!aliasCache.has(key)) aliasCache.set(key, resolveTitleAliases(item, options));
  let aliases;
  try { aliases = await aliasCache.get(key); }
  catch (error) { if (needsOffers) return direct; error.provider = "AniList"; throw error; }
  if (!aliases) return direct;
  if (needsOffers) return { ...direct, aliases: aliases.titles, anilistOffers: aliases.anilistOffers };
  const enriched = { ...item, anilistTitle: aliases.english || item.anilistTitle,
    titles: [...new Set([...(item.titles || []), ...aliases.titles])] };
  const result = await lookupJustWatch(enriched, country, { ...options,
    season: detectSeason({ ...seasonItem, titles: [...(seasonItem.titles || []), ...aliases.titles] }) });
  return { ...result, aliases: aliases.titles, anilistOffers: aliases.anilistOffers };
}

function mergeResult(previous, result, timestamp) {
  const negative = result.status !== "verified" || result.offers.length === 0;
  // Migrating a parent-series offer to an identified season corrects its scope;
  // the normal confirmation window still applies to subsequent availability loss.
  const seasonCorrection = result.status === "no-offers" && result.season >= 2 && previous?.lookupVersion !== LOOKUP_VERSION;
  if (previous?.status === "verified" && previous.offers?.length && negative && !seasonCorrection) {
    const firstSeenAt = previous.pendingNegative?.firstSeenAt || timestamp;
    if (Date.parse(timestamp) - Date.parse(firstSeenAt) < NEGATIVE_RETRY_MS) {
      return { ...previous, lastAttemptAt: timestamp, lastError: undefined, errorProvider: undefined,
        pendingNegative: { status: result.status, firstSeenAt }, nextRetryAt: new Date(Date.parse(firstSeenAt) + NEGATIVE_RETRY_MS).toISOString() };
    }
  }
  return { ...result, lookupVersion: LOOKUP_VERSION, checkedAt: timestamp, lastAttemptAt: timestamp };
}

async function enrichPlatforms(payload, cache = { version: 1, series: {} }, {
  countries = policy.COUNTRIES, lookup = lookupAvailability, now = Date.now(),
  budgetMs = 360000, concurrency = 1, ttlMs = 12 * 3600000, maxLookups = MAX_LOOKUPS_PER_RUN
} = {}) {
  const rows = validate(payload);
  const aliasCache = new Map();
  const aliasState = { unavailable: Date.parse(cache.cooldowns?.AniList || "") > now };
  const priorSeries = cache.series || {};
  const allowedCountries = new Set(countries.map(country => country.code));
  cache = { version: 1, series: Object.fromEntries(Object.entries(priorSeries).map(([key, entry]) => [key, {
    ...entry, countries: Object.fromEntries(Object.entries(entry.countries || {}).filter(([code]) => allowedCountries.has(code)))
  }])), cooldowns: { ...cache.cooldowns }, health: { ...cache.health } };
  const series = new Map();
  for (const row of rows) {
    if (row.scheduleStatus === "cancelled" || (!isPending(row) && Date.parse(row.releaseDate) < now - 7 * 86400000)) continue;
    const key = policy.seriesKey(row);
    if (!series.has(key)) series.set(key, row);
    else series.set(key, { ...row, ...series.get(key), titles: [...new Set([...(series.get(key).titles || []), ...(row.titles || [])])] });
  }
  const tasks = [];
  for (const [key, row] of series) {
    cache.series[key] = { ...cache.series[key], title: row.title, anilistOffers: Array.isArray(row.anilistOffers) ? row.anilistOffers : (cache.series[key]?.anilistOffers || []), countries: { ...cache.series[key]?.countries } };
    for (const country of countries) {
      const previous = cache.series[key].countries[country.code];
      const lastAttempt = Date.parse(previous?.lastAttemptAt || previous?.checkedAt || "") || 0;
      const target = { ...row, titles: [...new Set([...(row.titles || []), ...(cache.series[key].aliases || [])])] };
      const changedNames = previous?.inputSignature && previous.inputSignature !== inputSignature(target);
      const lifespan = previous?.status === "verified" ? ttlMs : NEGATIVE_RETRY_MS;
      const fresh = !changedNames && !previous?.pendingNegative && previous?.checkedAt &&
        previous.lookupVersion === LOOKUP_VERSION && now - Date.parse(previous.checkedAt) < lifespan;
      const retryLater = previous?.nextRetryAt ? now < Date.parse(previous.nextRetryAt) : previous?.lastError && now - lastAttempt < 3600000;
      if ((!fresh || previous?.lastError) && (!retryLater || changedNames)) tasks.push({ key, row, country, lastAttempt });
    }
  }
  tasks.sort((a, b) => Number(b.country.code === "ES") - Number(a.country.code === "ES") ||
    a.lastAttempt - b.lastAttempt || a.key.localeCompare(b.key) || a.country.code.localeCompare(b.country.code));
  const batch = tasks.slice(0, maxLookups);
  const health = { ...cache.health.JustWatch };
  // The first run with this record starts counting from the newest known answer.
  health.lastSuccessAt ||= Object.values(priorSeries).flatMap(entry => Object.values(entry.countries || {}))
    .map(record => record.checkedAt).filter(value => Number.isFinite(Date.parse(value))).sort().at(-1) || new Date(now).toISOString();
  const consulted = new Set();
  let cursor = 0, checked = 0, errors = 0, consecutiveErrors = 0, throttled = null;
  let rateLimited = Date.parse(cache.cooldowns.JustWatch || "") > now;
  const deadline = Date.now() + budgetMs;
  const throttledFetch = createThrottledFetch({ deadline });
  const timestamp = new Date(now).toISOString();
  async function worker() {
    while (cursor < batch.length && Date.now() < deadline && !rateLimited && consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
      const { key, row, country } = batch[cursor++];
      const previous = cache.series[key].countries[country.code];
      try {
        const target = { ...row, titles: [...new Set([...(row.titles || []), ...(cache.series[key].aliases || [])])] };
        const knownIds = [...new Set(Object.values(cache.series[key].countries).filter(record => record.status === "verified" && record.lookupVersion === LOOKUP_VERSION).map(record => record.justwatchId).filter(Boolean))];
        const result = await lookup(target, country, { previous, knownId: knownIds.length === 1 ? knownIds[0] : null, seasonItem: row, aliasCache, aliasState, signal: AbortSignal.timeout(Math.max(1, Math.min(LOOKUP_TIMEOUT_MS, deadline - Date.now()))), fetchImpl: throttledFetch });
        if (!["verified", "no-offers", "not-found"].includes(result.status) || !Array.isArray(result.offers)) throw new Error("Registro de plataformas inválido");
        if (Array.isArray(result.anilistOffers)) cache.series[key].anilistOffers = result.anilistOffers;
        cache.series[key].aliases = [...new Set([...(cache.series[key].aliases || []), row.title, row.anilistTitle,
          ...(row.titles || []), ...(result.aliases || []), result.matchedTitle].filter(Boolean))];
        const signature = inputSignature({ ...row, titles: [...new Set([...(row.titles || []), ...cache.series[key].aliases])] });
        cache.series[key].countries[country.code] = { ...mergeResult(previous, result, timestamp), inputSignature: signature };
        consulted.add(`${key}|${country.code}`);
        consecutiveErrors = 0;
      } catch (error) {
        // Running out of time is not a provider failure: leave it first in the queue.
        if (Date.now() >= deadline && !isThrottled(error.status)) break;
        errors++;
        if (error.provider === "AniList" && [403, 429].includes(error.status)) { aliasState.unavailable = true; cache.cooldowns.AniList = new Date(now + 3600000).toISOString(); }
        if (error.provider !== "AniList") {
          consecutiveErrors++;
          if (isThrottled(error.status)) { rateLimited = true; throttled = error; }
        }
        cache.series[key].countries[country.code] = { ...(previous || { status: "error", offers: [] }), lastAttemptAt: timestamp,
          lastError: error.provider === "AniList" ? "No se pudieron resolver los nombres; se reintentará automáticamente." : "No se pudo consultar JustWatch; se reintentará automáticamente.",
          errorProvider: error.provider || "JustWatch",
          consecutiveErrors: (previous?.consecutiveErrors || 0) + 1,
          nextRetryAt: new Date(now + Math.max(error.retryAfterMs || 0, Math.min(6 * 3600000, 15 * 60000 * 2 ** Math.min(previous?.consecutiveErrors || 0, 5)))).toISOString() };
      }
      const metadata = await (aliasCache.get(key) || Promise.resolve(null)).catch(() => null);
      if (Array.isArray(metadata?.anilistOffers)) cache.series[key].anilistOffers = metadata.anilistOffers;
      checked++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, worker));
  if (throttled) {
    health.throttledRuns = consulted.size ? 1 : (health.throttledRuns || 0) + 1;
    const pause = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** (health.throttledRuns - 1));
    cache.cooldowns.JustWatch = new Date(now + Math.max(pause, throttled.retryAfterMs || 0)).toISOString();
  } else if (consulted.size) health.throttledRuns = 0;
  const degraded = [];
  for (const country of countries) {
    const verifiedKeys = [...series.keys()].filter(key => priorSeries[key]?.countries?.[country.code]?.status === "verified" && consulted.has(`${key}|${country.code}`));
    // Unconfirmed removals count too: in small batches an outage would otherwise
    // be confirmed a few series at a time without ever reaching the threshold.
    const retained = verifiedKeys.filter(key => cache.series[key].countries[country.code]?.status === "verified" &&
      !cache.series[key].countries[country.code].pendingNegative).length;
    if (verifiedKeys.length >= MIN_VERIFIED_SAMPLE && retained < verifiedKeys.length * (1 - MAX_VERIFIED_LOSS_RATIO)) {
      if (process.env.ALLOW_DATA_DROP === "true") {
        console.warn(`::warning::Descenso de plataformas autorizado en ${country.code}: verificadas ${verifiedKeys.length} → ${retained}.`);
      } else {
        degraded.push({ country: country.code, previousVerified: verifiedKeys.length, receivedVerified: retained });
      }
    }
  }
  if (degraded.length) {
    // Restore every lost verification, including countries below the threshold.
    for (const key of series.keys()) for (const country of countries) {
      const previous = priorSeries[key]?.countries?.[country.code];
      if (previous?.status === "verified" && cache.series[key].countries[country.code]?.status !== "verified") {
        // Keep the attempt date so that restored records do not block the queue.
        cache.series[key].countries[country.code] = { ...previous, lastAttemptAt: timestamp };
      }
    }
  }
  if (consulted.size && !degraded.length) health.lastSuccessAt = timestamp;
  const outageMs = tasks.length ? Math.max(0, now - Date.parse(health.lastSuccessAt)) : 0;
  const outage = { lastSuccessAt: health.lastSuccessAt, days: Math.floor(outageMs / 86400000),
    alert: outageMs >= OUTAGE_ALERT_MS && !(now - Date.parse(health.lastAlertAt || "") < OUTAGE_REMINDER_MS) };
  if (outage.alert) health.lastAlertAt = timestamp;
  cache.health.JustWatch = health;
  // Keep cache entries for temporarily absent shows, but expire unused ones after 180 days.
  for (const [key, entry] of Object.entries(cache.series)) {
    if (series.has(key)) { entry.lastSeenAt = timestamp; continue; }
    if (now - Date.parse(entry.lastSeenAt || "1970-01-01") > 180 * 86400000) delete cache.series[key];
  }
  const enriched = rows.map(row => {
    const records = cache.series[policy.seriesKey(row)]?.countries || {};
    return policy.applyCountryPlatforms({ ...row, anilistOffers: cache.series[policy.seriesKey(row)]?.anilistOffers || row.anilistOffers || [], basePlatforms: policy.basePlatforms(row), platformsByCountry: records }, "ES", now);
  });
  const coverage = Object.fromEntries(countries.map(country => {
    const records = [...series.keys()].map(key => cache.series[key].countries[country.code]);
    return [country.code, { total: records.length, verified: records.filter(record => record?.status === "verified").length,
      pending: records.filter(record => !record?.checkedAt).length,
      stale: records.filter(record => record?.lastError || record?.pendingNegative || (record?.checkedAt && now - Date.parse(record.checkedAt) >= ttlMs)).length }];
  }));
  const issues = [];
  for (const [key, row] of series) for (const country of countries) {
    const record = cache.series[key].countries[country.code];
    const before = priorSeries[key]?.countries?.[country.code];
    let reason = record?.pendingNegative ? "availability-change-needs-confirmation" :
      before?.status === "verified" && record?.status !== "verified" ? "confirmed-availability-removed" :
      record?.lastError ? "lookup-error" : !record?.checkedAt ? "not-checked" :
      record?.status === "not-found" && policy.basePlatforms(row).hasAllowedPlatform ? "unresolved-title-with-source-platform" : "";
    if (reason) issues.push({ key, title: row.title, country: country.code, reason, status: record?.status || "pending",
      errorProvider: record?.errorProvider || null, lastAttemptAt: record?.lastAttemptAt || null });
  }
  const summary = { checked, errors, issues, degraded: degraded.length ? degraded : false, totalFailure: checked > 0 && errors === checked, queued: tasks.length - checked, rateLimited, retryAt: rateLimited ? cache.cooldowns.JustWatch : null, outage, coverage, countries: countries.map(country => country.code),
    source: "JustWatch", checkedAt: timestamp, series: series.size };
  return { payload: { ...payload, releases: enriched, platforms: summary }, cache, summary };
}

async function atomicWrite(filename, data) {
  await fs.writeFile(`${filename}.tmp`, JSON.stringify(data, null, 2) + "\n");
  await fs.rename(`${filename}.tmp`, filename);
}
async function main() {
  const root = path.resolve(__dirname, "..");
  const scheduleFile = path.join(root, "schedule.json");
  const cacheFile = path.join(root, "platform-cache.json");
  const payload = JSON.parse(await fs.readFile(scheduleFile, "utf8"));
  let cache;
  try { cache = JSON.parse(await fs.readFile(cacheFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const configured = process.env.JUSTWATCH_COUNTRIES?.split(",").map(code => code.trim().toUpperCase());
  if (configured?.some(code => !policy.COUNTRIES.some(country => country.code === code))) throw new Error("País JustWatch no soportado");
  const result = await enrichPlatforms(payload, cache, {
    countries: configured ? policy.COUNTRIES.filter(country => configured.includes(country.code)) : policy.COUNTRIES
  });
  await atomicWrite(path.join(process.env.RUNNER_TEMP || require("node:os").tmpdir(), "anime-platform-audit.json"), result.summary);
  await atomicWrite(cacheFile, result.cache);
  await atomicWrite(scheduleFile, result.payload);
  console.log(JSON.stringify(result.summary));
  // A provider outage is not a failed run: the timetable and the last valid
  // platforms are published. The workflow report fails only if it lasts for days.
  if (result.summary.degraded) console.warn("::warning::JustWatch degradado: se conservan los registros verificados anteriores y se publica el horario actualizado.");
  if (result.summary.errors) console.warn("JustWatch incompleto: se conserva la última información válida y se reintentará en el siguiente cron.");
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { LOOKUP_VERSION, detectSeason, lookupAvailability, enrichPlatforms, createThrottledFetch, main };
