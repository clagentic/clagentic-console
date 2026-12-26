/**
 * Loop Registry — unified storage for all Ralph Loops (one-off + scheduled).
 *
 * Stores loop records in ~/.clay/loops/{encodedCwd}.jsonl
 * Each record represents a job defined via ralph-loop (PROMPT.md + JUDGE.md).
 * Records with a `cron` field are checked every 30s and auto-triggered.
 * Records without cron are one-off (standard Ralph Loop behavior).
 */

var fs = require("fs");
var path = require("path");
var { CONFIG_DIR } = require("./config");
var { encodeCwd } = require("./utils");
var { scheduleColor } = require("./schedule-color");

// NOTE: this regex mirrors validateLoopId() in project-loop.js. A circular
// import prevents sharing the function directly (project-loop requires this
// module). If the allowlist changes, update both. Tracked: lr-d049 nit.
var LOOP_ID_RE = /^loop_[A-Za-z0-9_-]+$/;

// --- Cron parser (5-field: minute hour day-of-month month day-of-week) ---

function parseCronField(field, min, max) {
  var values = [];
  var parts = field.split(",");
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i].trim();

    // wildcard with step: */N
    if (part.indexOf("/") !== -1) {
      var slashParts = part.split("/");
      var step = parseInt(slashParts[1], 10);
      // Guard: step must be a positive integer. step=0 causes an infinite loop
      // (v += 0 never advances); non-integer steps are not valid cron syntax.
      if (!Number.isInteger(step) || step < 1) {
        throw new Error("invalid cron step value: " + slashParts[1] + " (must be a positive integer)");
      }
      var rangeStr = slashParts[0];
      var rangeMin = min;
      var rangeMax = max;
      if (rangeStr !== "*") {
        var rp = rangeStr.split("-");
        rangeMin = parseInt(rp[0], 10);
        rangeMax = rp.length > 1 ? parseInt(rp[1], 10) : rangeMin;
      }
      for (var v = rangeMin; v <= rangeMax; v += step) {
        values.push(v);
      }
      continue;
    }

    // wildcard
    if (part === "*") {
      for (var v = min; v <= max; v++) {
        values.push(v);
      }
      continue;
    }

    // range: N-M
    if (part.indexOf("-") !== -1) {
      var rangeParts = part.split("-");
      var from = parseInt(rangeParts[0], 10);
      var to = parseInt(rangeParts[1], 10);
      for (var v = from; v <= to; v++) {
        values.push(v);
      }
      continue;
    }

    // single value
    values.push(parseInt(part, 10));
  }
  return values;
}

function parseCron(expr) {
  var fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  return {
    minutes: parseCronField(fields[0], 0, 59),
    hours: parseCronField(fields[1], 0, 23),
    daysOfMonth: parseCronField(fields[2], 1, 31),
    months: parseCronField(fields[3], 1, 12),
    daysOfWeek: parseCronField(fields[4], 0, 6),
  };
}

function cronMatches(parsed, date) {
  var minute = date.getMinutes();
  var hour = date.getHours();
  var dayOfMonth = date.getDate();
  var month = date.getMonth() + 1;
  var dayOfWeek = date.getDay();

  return (
    parsed.minutes.indexOf(minute) !== -1 &&
    parsed.hours.indexOf(hour) !== -1 &&
    parsed.daysOfMonth.indexOf(dayOfMonth) !== -1 &&
    parsed.months.indexOf(month) !== -1 &&
    parsed.daysOfWeek.indexOf(dayOfWeek) !== -1
  );
}

/**
 * Calculate next run time from a cron expression after a given date.
 * Brute-force: check each minute for up to 366 days.
 */
function nextRunTime(cronExpr, after) {
  var parsed = parseCron(cronExpr);
  if (!parsed) return null;

  var d = new Date(after || Date.now());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);

  var limit = 366 * 24 * 60;
  for (var i = 0; i < limit; i++) {
    if (cronMatches(parsed, d)) {
      return d.getTime();
    }
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

// What a record keeps of the people who had it, beside personId.
var PEOPLE_FIELDS = ["madeBy", "takenBy", "takenAt", "pausedBy", "stoppedBy"];

// What changes on a record when it becomes `personId`'s: who took it over and
// when, and who made it where that was not kept yet. Empty when it is theirs.
// nameOf(userId) answers the name a page shows.
function takenOverBy(record, personId, nameOf) {
  if (!personId || record.personId === personId) return {};
  var fields = { takenBy: nameOf(personId), takenAt: Date.now() };
  if (!record.madeBy && !record.takenAt && record.personId) fields.madeBy = nameOf(record.personId);
  return fields;
}

// --- Loop Registry factory ---

function createLoopRegistry(opts) {
  var cwd = opts.cwd;
  var onTrigger = opts.onTrigger;
  // A page that cannot be told never fails the work on a record.
  var onChange = opts.onChange && function (list) {
    try { opts.onChange(list); } catch (e) { console.error("[loop-registry] Change notice failed:", e.message); }
  };

  var encoded = encodeCwd(cwd);
  var registryDir = path.join(CONFIG_DIR, "loops");
  var registryPath = path.join(registryDir, encoded + ".jsonl");

  var records = [];
  var timerId = null;
  var CHECK_INTERVAL = 30 * 1000;
  var lastTriggeredMinute = {};

  // --- Persistence (JSONL) ---

  function load() {
    try {
      var raw = fs.readFileSync(registryPath, "utf8");
      var lines = raw.trim().split("\n");
      records = [];
      for (var i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        try {
          var rec = JSON.parse(lines[i]);
          // Recalculate nextRunAt for scheduled records
          if (rec.cron && rec.enabled) {
            rec.nextRunAt = nextRunTime(rec.cron);
          } else if (!rec.cron && rec.enabled && rec.date && rec.time && rec.source === "schedule") {
            // One-off: recalculate from date+time
            var dtP = rec.date.split("-");
            var tmP = rec.time.split(":");
            var runD = new Date(parseInt(dtP[0], 10), parseInt(dtP[1], 10) - 1, parseInt(dtP[2], 10), parseInt(tmP[0], 10), parseInt(tmP[1], 10), 0);
            rec.nextRunAt = runD.getTime();
          }
          if (rec.color !== undefined) rec.color = scheduleColor(rec.color);
          records.push(rec);
        } catch (e) {
          // skip malformed line
        }
      }
    } catch (e) {
      records = [];
    }
  }

  function save() {
    try {
      fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
      var lines = [];
      for (var i = 0; i < records.length; i++) {
        lines.push(JSON.stringify(records[i]));
      }
      var tmpPath = registryPath + ".tmp";
      fs.writeFileSync(tmpPath, lines.join("\n") + "\n");
      fs.renameSync(tmpPath, registryPath);
    } catch (e) {
      console.error("[loop-registry] Failed to save:", e.message);
    }
  }

  // --- Timer (scheduled loops only) ---

  function startTimer() {
    if (timerId) return;
    timerId = setInterval(function () {
      tick();
    }, CHECK_INTERVAL);
    tick();
  }

  function stopTimer() {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  // One record's failure is its own: the others still run. Until its next run
  // is set, a record's turn only works out its own time, and it is still due
  // after an error there: only then is it switched off.
  function guarded(work) {
    return function (rec) {
      try {
        work(rec);
      } catch (e) {
        var untimed = rec.nextRunAt && rec.nextRunAt <= Date.now();
        console.error("[loop-registry] " + (untimed ? "Switched off " : "Error at ") + rec.id + ": " + e.message);
        if (!untimed) return;
        rec.enabled = false;
        rec.nextRunAt = null;
        save();
        if (onChange) onChange(records);
      }
    };
  }

  function tick() {
    var now = Date.now();
    var nowMinuteKey = Math.floor(now / 60000);

    records.forEach(guarded(function (rec) {
      if (!rec.enabled) return;
      if (!rec.nextRunAt) return;
      if (rec.nextRunAt > now) return;

      // Avoid double-trigger within same minute
      var triggerKey = rec.id + "_" + nowMinuteKey;
      if (lastTriggeredMinute[triggerKey]) return;
      lastTriggeredMinute[triggerKey] = true;

      // Clean old trigger keys
      var keys = Object.keys(lastTriggeredMinute);
      for (var k = 0; k < keys.length; k++) {
        var keyParts = keys[k].split("_");
        var keyMinute = parseInt(keyParts[keyParts.length - 1], 10);
        if (keyMinute < nowMinuteKey - 1) {
          delete lastTriggeredMinute[keys[k]];
        }
      }

      // Check recurrenceEnd conditions before triggering
      if (rec.recurrenceEnd) {
        var shouldDisable = false;
        if (rec.recurrenceEnd.type === "until" && rec.recurrenceEnd.date) {
          var reParts = rec.recurrenceEnd.date.split("-");
          var endDate = new Date(parseInt(reParts[0], 10), parseInt(reParts[1], 10) - 1, parseInt(reParts[2], 10), 23, 59, 59, 999);
          if (now > endDate.getTime()) {
            shouldDisable = true;
          }
        } else if (rec.recurrenceEnd.type === "after" && rec.recurrenceEnd.count > 0) {
          if (countedRuns(rec).length >= rec.recurrenceEnd.count) {
            shouldDisable = true;
          }
        }
        if (shouldDisable) {
          rec.enabled = false;
          rec.nextRunAt = null;
          save();
          if (onChange) onChange(records);
          return;
        }
      }

      // Check intervalEnd conditions before triggering
      if (rec.intervalEnd) {
        var skipTrigger = false;
        if (rec.intervalEnd.type === "until" && rec.intervalEnd.time) {
          // Stop at a specific time of day
          var nowDate = new Date(now);
          var ieParts = rec.intervalEnd.time.split(":");
          var stopH = parseInt(ieParts[0], 10);
          var stopM = parseInt(ieParts[1], 10) || 0;
          var nowMinOfDay = nowDate.getHours() * 60 + nowDate.getMinutes();
          if (nowMinOfDay >= stopH * 60 + stopM) {
            skipTrigger = true;
          }
        } else if (rec.intervalEnd.type === "after" && rec.intervalEnd.count > 0) {
          // Stop after N runs today
          var todayStart = new Date(now);
          todayStart.setHours(0, 0, 0, 0);
          var todayStartMs = todayStart.getTime();
          var todayRuns = countedRuns(rec).filter(function (r) { return r.startedAt >= todayStartMs; });
          if (todayRuns.length >= rec.intervalEnd.count) {
            skipTrigger = true;
          }
        }
        if (skipTrigger) {
          // Advance nextRunAt without triggering
          if (rec.cron) {
            rec.nextRunAt = nextRunTime(rec.cron, now);
          }
          save();
          return;
        }
      }

      // Update nextRunAt
      rec.lastRunAt = now;
      if (rec.cron) {
        rec.nextRunAt = nextRunTime(rec.cron, now);
      } else {
        // One-off schedule: disable after firing
        rec.nextRunAt = null;
        rec.enabled = false;
      }
      save();
      if (onChange) onChange(records);

      console.log("[loop-registry] Triggering scheduled loop: " + rec.name + " (" + rec.id + ")");
      if (onTrigger) {
        try { onTrigger(rec); } catch (e) {
          console.error("[loop-registry] Trigger error:", e.message);
        }
      }
    }));
  }

  // The runs that count towards a schedule's end: a refused run never ran.
  function countedRuns(rec) {
    return (rec.runs || []).filter(function (r) { return !r.refused; });
  }

  // The last 20 runs of each kind, so that refusals never push out a run that
  // counts.
  function trimRuns(runs) {
    var left = { true: 20, false: 20 };
    return runs.slice().reverse().filter(function (r) { return left[!!r.refused]-- > 0; }).reverse();
  }

  // --- CRUD ---

  function register(data) {
    // Validate caller-supplied id before storing it.
    // Auto-generated IDs (the default) always pass the regex; this guard
    // blocks client-supplied IDs that could later be used in path construction.
    var suppliedId = data.id || null;
    if (suppliedId !== null && !LOOP_ID_RE.test(suppliedId)) {
      throw new Error("invalid_loop_id: " + suppliedId);
    }
    var rec = {
      id: suppliedId || ("loop_" + Date.now() + "_" + require("crypto").randomBytes(3).toString("hex")),
      name: data.name || "Untitled",
      task: data.task || "",
      cron: data.cron || null,
      enabled: data.cron ? (data.enabled !== false) : false,
      maxIterations: (data.maxIterations >= 1) ? data.maxIterations : 20,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastRunAt: null,
      lastRunResult: null,
      nextRunAt: null,
      description: data.description || "",
      date: data.date || null,
      time: data.time || null,
      allDay: data.allDay !== undefined ? data.allDay : true,
      linkedTaskId: data.linkedTaskId || null,
      craftingSessionId: data.craftingSessionId || null,
      source: data.source || null,
      // Who the loop runs as in os-users mode. Set by the console from the
      // connection, never from a client's message.
      personId: data.personId || null,
      color: scheduleColor(data.color),
      recurrenceEnd: data.recurrenceEnd || null,
      mode: data.mode || "loop",
      prompt: data.prompt || null,
      skipIfRunning: data.skipIfRunning !== undefined ? data.skipIfRunning : true,
      intervalEnd: data.intervalEnd || null,
      // "Approve tools automatically during this loop": only an explicit false
      // turns it off, and a record from before the field existed approves.
      approveToolsAutomatically: data.approveToolsAutomatically !== false,
      runs: [],
    };
    // In os-users mode the console gives the fingerprint of the text the person
    // took on; never taken from a client's message. A new record has one only
    // when it comes with the person in the same call.
    if (data.textPrint) rec.textPrint = data.textPrint;
    PEOPLE_FIELDS.forEach(function (key) { if (data[key]) rec[key] = data[key]; });
    if (rec.cron && rec.enabled) {
      rec.nextRunAt = nextRunTime(rec.cron);
    } else if (!rec.cron && data.lastRunAt && data.enabled === false) {
      // A one-off that has run, imported from another project, is not armed again.
      rec.lastRunAt = data.lastRunAt;
    } else if (!rec.cron && rec.date && rec.time && rec.source === "schedule") {
      // One-off schedule: compute nextRunAt from date + time
      var dtParts = rec.date.split("-");
      var tmParts = rec.time.split(":");
      var runDate = new Date(parseInt(dtParts[0], 10), parseInt(dtParts[1], 10) - 1, parseInt(dtParts[2], 10), parseInt(tmParts[0], 10), parseInt(tmParts[1], 10), 0);
      rec.nextRunAt = runDate.getTime();
      rec.enabled = true;
    }
    records.push(rec);
    save();
    if (onChange) onChange(records);
    return rec;
  }

  function update(id, data) {
    var stored = getById(id);
    if (!stored) return null;
    // Worked out on a copy: a value that cannot be used leaves the record as it was.
    var rec = Object.assign({}, stored);
    var wasEnabled = rec.enabled;
    var wasNextRunAt = rec.nextRunAt;
    var wasWhen = JSON.stringify([rec.cron, rec.date, rec.time]);

    if (data.name !== undefined) rec.name = data.name;
    if (data.cron !== undefined) rec.cron = data.cron;
    if (data.enabled !== undefined) rec.enabled = data.enabled;
    if (data.maxIterations !== undefined) rec.maxIterations = data.maxIterations;
    if (data.date !== undefined) rec.date = data.date;
    if (data.time !== undefined) rec.time = data.time;
    if (data.recurrenceEnd !== undefined) rec.recurrenceEnd = data.recurrenceEnd;
    if (data.mode !== undefined) rec.mode = data.mode;
    if (data.prompt !== undefined) rec.prompt = data.prompt;
    if (data.description !== undefined) rec.description = data.description;
    if (data.color !== undefined) rec.color = scheduleColor(data.color);
    if (data.allDay !== undefined) rec.allDay = data.allDay;
    if (data.linkedTaskId !== undefined) rec.linkedTaskId = data.linkedTaskId;
    if (data.skipIfRunning !== undefined) rec.skipIfRunning = data.skipIfRunning;
    if (data.intervalEnd !== undefined) rec.intervalEnd = data.intervalEnd;
    if (typeof data.approveToolsAutomatically === "boolean") rec.approveToolsAutomatically = data.approveToolsAutomatically;
    rec.updatedAt = Date.now();
    if (rec.cron && rec.enabled) {
      rec.nextRunAt = nextRunTime(rec.cron);
    } else if (!rec.cron && rec.source === "schedule" && wasWhen === JSON.stringify([rec.cron, rec.date, rec.time])) {
      // Its date, time and repetition are as they were, so it stays armed or,
      // once it has run, stays done.
      rec.enabled = wasEnabled;
      rec.nextRunAt = wasNextRunAt;
    } else if (!rec.cron && rec.date && rec.time && rec.source === "schedule") {
      var dtP2 = rec.date.split("-");
      var tmP2 = rec.time.split(":");
      var runD2 = new Date(parseInt(dtP2[0], 10), parseInt(dtP2[1], 10) - 1, parseInt(dtP2[2], 10), parseInt(tmP2[0], 10), parseInt(tmP2[1], 10), 0);
      rec.nextRunAt = runD2.getTime();
      rec.enabled = true;
    } else {
      rec.nextRunAt = null;
    }

    Object.assign(stored, rec);
    save();
    if (onChange) onChange(records);
    return stored;
  }

  function updateRecord(id, data) {
    var rec = getById(id);
    if (!rec) return null;
    var person = rec.personId;
    var keys = Object.keys(data);
    for (var i = 0; i < keys.length; i++) {
      rec[keys[i]] = data[keys[i]];
    }
    if (keys.indexOf("color") !== -1) rec.color = scheduleColor(rec.color);
    // A person and a fingerprint stay together: a person set or changed without
    // a new fingerprint leaves none, in every mode.
    if (rec.personId !== person && data.textPrint === undefined) delete rec.textPrint;
    save();
    if (onChange) onChange(records);
    return rec;
  }

  function remove(id) {
    var idx = -1;
    for (var i = 0; i < records.length; i++) {
      if (records[i].id === id) { idx = i; break; }
    }
    if (idx === -1) return false;
    records.splice(idx, 1);
    save();
    if (onChange) onChange(records);
    return true;
  }

  function toggleEnabled(id) {
    var rec = getById(id);
    if (!rec || !rec.cron) return null; // only toggle scheduled loops
    var nextAt = rec.enabled ? null : nextRunTime(rec.cron);
    rec.enabled = !rec.enabled;
    rec.updatedAt = Date.now();
    rec.nextRunAt = nextAt;
    save();
    if (onChange) onChange(records);
    return rec;
  }

  function recordRun(id, result) {
    var rec = getById(id);
    if (!rec) return;
    rec.lastRunAt = result.startedAt || Date.now();
    rec.lastRunResult = result.reason || null;
    var run = {
      startedAt: result.startedAt || rec.lastRunAt,
      finishedAt: Date.now(),
      result: result.reason || "unknown",
      iterations: result.iterations || 0,
    };
    if (result.refused) run.refused = true;
    rec.runs = trimRuns(rec.runs.concat(run));
    save();
    if (onChange) onChange(records);
  }

  function getAll() {
    return records;
  }

  function getById(id) {
    for (var i = 0; i < records.length; i++) {
      if (records[i].id === id) return records[i];
    }
    return null;
  }

  function getScheduled() {
    var result = [];
    for (var i = 0; i < records.length; i++) {
      if (records[i].cron) result.push(records[i]);
    }
    return result;
  }

  return {
    load: load,
    save: save,
    startTimer: startTimer,
    stopTimer: stopTimer,
    register: register,
    update: update,
    updateRecord: updateRecord,
    remove: remove,
    toggleEnabled: toggleEnabled,
    recordRun: recordRun,
    getAll: getAll,
    getById: getById,
    getScheduled: getScheduled,
    nextRunTime: nextRunTime,
  };
}

module.exports = {
  createLoopRegistry: createLoopRegistry,
  // Exported for unit testing.
  parseCronField: parseCronField,
  parseCron: parseCron,
  nextRunTime: nextRunTime,
  takenOverBy: takenOverBy,
};
