// Ashby Prod -> Sandbox Custom Fields & Selectable Values Sync (Audit-Verified Single-Step Version)
// - Paginates through ALL custom fields via nextCursor (no 100-item ceiling)
// - Fetches Sandbox with includeArchived: true to detect archived name collisions upfront
// - Normalizes Offer_Version/Offer and Opening_Version/Opening during matching
// - Preserves isPrivate, description, isDateOnlyField, isRequired, and isEditableOnlyViaPublicApi
// - Skips ValueSelect/MultiValueSelect creation when 0 active options exist
// - Asserts HTTP 2xx AND data.success === true on every call (Ashby's RPC-style envelope reports validation results in the body)
// - Enforces MAX_VALUE_ARCHIVES before any write; runs Sandbox writes sequentially with 200ms pacing

const DRY_RUN = true;          // Keep true during Day 1 testing; set false only after verifying counts
const MAX_VALUE_ARCHIVES = 50; // Circuit breaker: stop before writing if > 50 dropdown options would be archived
const MAX_PAGES = 20;          // Safety cap: 20 pages x 100 = 2,000 custom fields max
const WRITE_DELAY_MS = 200;    // Gentle pacing between sequential Sandbox write calls

const ASHBY_BASE = "https://api.ashbyhq.com";

const TARGET_OBJECT_TYPES = new Set([
  "Offer",
  "Offer_Version",
  "Candidate",
  "Job",
  "Opening",
  "Opening_Version",
  "Application",
]);

const SELECT_FIELD_TYPES = new Set(["ValueSelect", "MultiValueSelect"]);

// Ashby requires Offer_Version / Opening_Version when creating Offer or Opening fields
const CREATE_OBJECT_TYPE_MAP = {
  Opening: "Opening_Version",
  Opening_Version: "Opening_Version",
  Offer: "Offer_Version",
  Offer_Version: "Offer_Version",
  Job: "Job",
  Candidate: "Candidate",
  Application: "Application",
};

const REQUIRED_SUPPORTED_TYPES = new Set([
  "Job",
  "Job_Posting",
  "Opening",
  "Opening_Version",
  "Offer",
  "Offer_Version",
  "Talent_Project",
]);

const API_ONLY_SUPPORTED_TYPES = new Set([
  "Job",
  "Job_Posting",
  "Opening",
  "Opening_Version",
]);

function norm(str) {
  return String(str ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function canonicalObjectType(objectType) {
  if (objectType === "Offer_Version") return "Offer";
  if (objectType === "Opening_Version") return "Opening";
  return objectType;
}

function fieldKey(title, objectType) {
  return `${norm(title)}::${norm(canonicalObjectType(objectType))}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function basicAuthHeader(apiKey) {
  return "Basic " + Buffer.from(`${apiKey}:`).toString("base64");
}

async function ashbyPost(endpoint, apiKey, body) {
  const res = await fetch(`${ASHBY_BASE}/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: basicAuthHeader(apiKey),
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${endpoint}: HTTP ${res.status} non-JSON response`);
  }

  // CRITICAL: Ashby returns HTTP 200 with { success: false, errorInfo: {...} } on 4XX-class errors
  if (!res.ok || !data || data.success !== true) {
    const code = data?.errorInfo?.code || data?.errors?.[0] || `HTTP_${res.status}`;
    const msg = data?.errorInfo?.message || "Ashby request failed";
    const err = new Error(`${endpoint} failed: ${code} (${msg})`);
    err.ashbyCode = code;
    throw err;
  }
  return data;
}

// Read-only helper: ONLY calls /customField.list and paginates via nextCursor
async function fetchAllCustomFields(apiKey, label, includeArchived) {
  const all = [];
  let cursor;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const payload = { limit: 100, includeArchived };
    if (cursor) payload.cursor = cursor;

    const data = await ashbyPost("customField.list", apiKey, payload);

    if (!Array.isArray(data.results)) {
      throw new Error(`${label}: missing results array on page ${page}`);
    }
    all.push(...data.results);

    if (!data.moreDataAvailable) {
      return all;
    }
    if (!data.nextCursor) {
      throw new Error(`${label}: moreDataAvailable=true but nextCursor is missing`);
    }
    cursor = data.nextCursor;
  }

  throw new Error(`${label}: exceeded MAX_PAGES (${MAX_PAGES}); aborting rather than syncing partial data`);
}

function buildCreatePayload(pf) {
  const mappedObjectType = CREATE_OBJECT_TYPE_MAP[pf.objectType] || pf.objectType;
  const createBody = {
    title: pf.title,
    fieldType: pf.fieldType,
    objectType: mappedObjectType,
  };

  if (pf.description != null) createBody.description = pf.description;
  // Preserve isPrivate so private Prod Offer fields never become non-private in Sandbox
  if (typeof pf.isPrivate === "boolean") createBody.isPrivate = pf.isPrivate;
  if (pf.fieldType === "Date" && typeof pf.isDateOnlyField === "boolean") {
    createBody.isDateOnlyField = pf.isDateOnlyField;
  }
  if (REQUIRED_SUPPORTED_TYPES.has(mappedObjectType) && typeof pf.isRequired === "boolean") {
    createBody.isRequired = pf.isRequired;
  }
  if (API_ONLY_SUPPORTED_TYPES.has(mappedObjectType) && typeof pf.isEditableOnlyViaPublicApi === "boolean") {
    createBody.isEditableOnlyViaPublicApi = pf.isEditableOnlyViaPublicApi;
  }

  if (SELECT_FIELD_TYPES.has(pf.fieldType)) {
    const activeOptions = (pf.selectableValues || [])
      .filter((v) => !v.isArchived)
      .map((v) => ({ label: v.label, value: v.value }));
    if (activeOptions.length === 0) {
      // Ashby OpenAPI requires selectableValues for ValueSelect / MultiValueSelect
      return { skip: true, reason: "no_active_selectable_values" };
    }
    createBody.selectableValues = activeOptions;
  }

  return { skip: false, body: createBody };
}

function diffSelectableValues(prodValues, sandboxValues) {
  const activeProd = (prodValues || []).filter((v) => !v.isArchived);
  const activeProdByValue = new Map();
  const activeProdByLabel = new Map();

  for (const pv of activeProd) {
    activeProdByValue.set(norm(pv.value), pv);
    activeProdByLabel.set(norm(pv.label), pv);
  }

  const merged = [];
  const handledProdValues = new Set();
  const handledProdLabels = new Set();
  const seenSandboxValues = new Set();

  let added = 0;
  let archived = 0;
  let reactivated = 0;
  let changed = false;

  // 1. Keep, update label, reactivate, or archive existing Sandbox options (never duplicate)
  for (const sv of sandboxValues || []) {
    const valKey = norm(sv.value);
    const lblKey = norm(sv.label);
    if (seenSandboxValues.has(valKey)) continue;
    seenSandboxValues.add(valKey);

    const prodMatch = activeProdByValue.get(valKey) || activeProdByLabel.get(lblKey);
    if (prodMatch) {
      handledProdValues.add(norm(prodMatch.value));
      handledProdLabels.add(norm(prodMatch.label));

      if (sv.isArchived) {
        reactivated++;
        changed = true;
      } else if (prodMatch.label !== sv.label) {
        changed = true;
      }

      // Preserve Sandbox's existing value key so existing test records stay linked
      merged.push({ label: prodMatch.label, value: sv.value, isArchived: false });
    } else {
      if (!sv.isArchived) {
        archived++;
        changed = true;
      }
      merged.push({ label: sv.label, value: sv.value, isArchived: true });
    }
  }

  // 2. Append only genuinely new active Production options
  for (const pv of activeProd) {
    const valKey = norm(pv.value);
    const lblKey = norm(pv.label);
    if (handledProdValues.has(valKey) || handledProdLabels.has(lblKey)) continue;

    handledProdValues.add(valKey);
    handledProdLabels.add(lblKey);
    merged.push({ label: pv.label, value: pv.value, isArchived: false });
    added++;
    changed = true;
  }

  return { merged, added, archived, reactivated, changed };
}

try {
  // Pass keys via Input Data from a private Zapier app (or swap ashbyPost to use API by Zapier via @zapier/zapier-sdk)
  const prodKey = inputData.prodApiKey;
  const sandboxKey = inputData.sandboxApiKey;
  if (!prodKey || !sandboxKey) {
    throw new Error("Missing prodApiKey or sandboxApiKey in Input Data");
  }

  // 1. Read Production (active only) and Sandbox (including archived to detect collisions upfront)
  const [prodAll, sandboxAll] = await Promise.all([
    fetchAllCustomFields(prodKey, "Production", false),
    fetchAllCustomFields(sandboxKey, "Sandbox", true),
  ]);

  const prodFields = prodAll.filter((f) => !f.isArchived && TARGET_OBJECT_TYPES.has(f.objectType));
  const sandboxActive = sandboxAll.filter((f) => !f.isArchived && TARGET_OBJECT_TYPES.has(f.objectType));
  const sandboxArchived = sandboxAll.filter((f) => f.isArchived && TARGET_OBJECT_TYPES.has(f.objectType));

  // 2. Index active and archived Sandbox fields by normalized title + canonical objectType
  const sandboxActiveByKey = new Map();
  for (const sf of sandboxActive) {
    sandboxActiveByKey.set(fieldKey(sf.title, sf.objectType), sf);
  }
  const sandboxArchivedKeys = new Set();
  for (const sf of sandboxArchived) {
    sandboxArchivedKeys.add(fieldKey(sf.title, sf.objectType));
  }

  const matchedSandboxIds = new Set();
  const fieldsToCreate = [];
  const valueUpdates = [];

  let plannedAdded = 0;
  let plannedArchived = 0;
  let plannedReactivated = 0;
  let archivedClashes = 0;
  let skippedEmptyDropdowns = 0;

  for (const pf of prodFields) {
    const key = fieldKey(pf.title, pf.objectType);
    const existing = sandboxActiveByKey.get(key);

    if (!existing) {
      if (sandboxArchivedKeys.has(key)) {
        archivedClashes++;
        continue;
      }
      const built = buildCreatePayload(pf);
      if (built.skip) {
        skippedEmptyDropdowns++;
        continue;
      }
      fieldsToCreate.push(built.body);
      continue;
    }

    matchedSandboxIds.add(existing.id);

    if (SELECT_FIELD_TYPES.has(pf.fieldType) && SELECT_FIELD_TYPES.has(existing.fieldType)) {
      const diff = diffSelectableValues(pf.selectableValues, existing.selectableValues);
      if (diff.changed) {
        valueUpdates.push({
          customFieldId: existing.id,
          selectableValues: diff.merged,
          counts: { added: diff.added, archived: diff.archived, reactivated: diff.reactivated },
        });
        plannedAdded += diff.added;
        plannedArchived += diff.archived;
        plannedReactivated += diff.reactivated;
      }
    }
  }

  // 3. Collect active Sandbox-only fields as stale for manual archiving in Ashby Admin UI
  const staleFields = sandboxActive
    .filter((sf) => !matchedSandboxIds.has(sf.id))
    .map((sf) => ({
      objectType: sf.objectType,
      title: sf.title,
      fieldType: sf.fieldType,
      id: sf.id,
    }));

  // 4. Pre-write safety circuit breaker
  if (plannedArchived > MAX_VALUE_ARCHIVES) {
    output = {
      status: "blocked_safety_limit",
      reason: `Planned value archives (${plannedArchived}) exceeded limit (${MAX_VALUE_ARCHIVES})`,
      dryRun: DRY_RUN ? "true" : "false",
      fieldsCreated: 0,
      fieldsUpdated: 0,
      fieldsToCreateCount: fieldsToCreate.length,
      fieldsToUpdateCount: valueUpdates.length,
      optionsAdded: plannedAdded,
      optionsArchived: plannedArchived,
      optionsReactivated: plannedReactivated,
      writeErrors: 0,
      archivedClashes,
      skippedEmptyDropdowns,
      staleFieldsCount: staleFields.length,
      staleFieldsJson: JSON.stringify(staleFields),
    };
  } else if (DRY_RUN) {
    output = {
      status: "ok",
      reason: "",
      dryRun: "true",
      fieldsCreated: 0,
      fieldsUpdated: 0,
      fieldsToCreateCount: fieldsToCreate.length,
      fieldsToUpdateCount: valueUpdates.length,
      optionsAdded: plannedAdded,
      optionsArchived: plannedArchived,
      optionsReactivated: plannedReactivated,
      writeErrors: 0,
      archivedClashes,
      skippedEmptyDropdowns,
      staleFieldsCount: staleFields.length,
      staleFieldsJson: JSON.stringify(staleFields),
    };
  } else {
    // 5. Apply writes sequentially to SANDBOX ONLY
    let fieldsCreated = 0;
    let fieldsUpdated = 0;
    let actualAdded = 0;
    let actualArchived = 0;
    let actualReactivated = 0;
    let writeErrors = 0;

    for (const body of fieldsToCreate) {
      try {
        await ashbyPost("customField.create", sandboxKey, body);
        fieldsCreated++;
      } catch (err) {
        if (err.ashbyCode === "custom_field_already_exists") {
          archivedClashes++;
        } else {
          writeErrors++;
        }
      }
      await sleep(WRITE_DELAY_MS);
    }

    for (const upd of valueUpdates) {
      try {
        await ashbyPost("customField.updateSelectableValues", sandboxKey, {
          customFieldId: upd.customFieldId,
          selectableValues: upd.selectableValues,
        });
        fieldsUpdated++;
        actualAdded += upd.counts.added;
        actualArchived += upd.counts.archived;
        actualReactivated += upd.counts.reactivated;
      } catch {
        writeErrors++;
      }
      await sleep(WRITE_DELAY_MS);
    }

    output = {
      status: writeErrors > 0 ? "partial_error" : "ok",
      reason: writeErrors > 0 ? `${writeErrors} Sandbox write call(s) failed; check Zap history` : "",
      dryRun: "false",
      fieldsCreated,
      fieldsUpdated,
      fieldsToCreateCount: fieldsToCreate.length,
      fieldsToUpdateCount: valueUpdates.length,
      optionsAdded: actualAdded,
      optionsArchived: actualArchived,
      optionsReactivated: actualReactivated,
      writeErrors,
      archivedClashes,
      skippedEmptyDropdowns,
      staleFieldsCount: staleFields.length,
      staleFieldsJson: JSON.stringify(staleFields),
    };
  }
} catch (err) {
  output = {
    status: "error",
    reason: String(err && err.message ? err.message : err).slice(0, 200),
    dryRun: DRY_RUN ? "true" : "false",
    fieldsCreated: 0,
    fieldsUpdated: 0,
    fieldsToCreateCount: 0,
    fieldsToUpdateCount: 0,
    optionsAdded: 0,
    optionsArchived: 0,
    optionsReactivated: 0,
    writeErrors: 0,
    archivedClashes: 0,
    skippedEmptyDropdowns: 0,
    staleFieldsCount: 0,
    staleFieldsJson: "[]",
  };
}
