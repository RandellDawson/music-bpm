import "dotenv/config";
import express from "express";
import multer from "multer";
import { parse } from "csv-parse/sync";
import crypto from "crypto";
import { pathToFileURL } from "node:url";

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 0, parts: 1 } });

const PORT = process.env.PORT || 3000;
const API_KEY = () => process.env.GETSONGBPM_API_KEY;

const jobs = new Map();
const MAX_JOBS = 3;
const MAX_ROWS = 10000;
const JOB_TTL = 60 * 60 * 1000;
setInterval(() => {
  for (const [id, job] of jobs) {
    if (job.done && Date.now() - job.finishedAt >= JOB_TTL) jobs.delete(id);
  }
}, 60000).unref();

function clean(value) {
  return String(value ?? "").trim();
}

function hasExistingBpm(value) {
  return clean(value) !== "" && clean(value) !== "?";
}

function alternateBpm(value) {
  const bpm = Number(value);
  if (!Number.isFinite(bpm) || bpm <= 0) return "";
  return bpm < 100 ? bpm * 2 : bpm >= 180 ? bpm / 2 : "";
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function csvEscape(value) {
  const str = String(value ?? "").replace(/"/g, '""');
  return `"${str}"`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

let lookupQueue = Promise.resolve();

function lookupBpm(artist, title) {
  const task = lookupQueue.then(async () => {
    try {
      return await requestBpm(artist, title);
    } finally {
      await sleep(2000);
    }
  });
  lookupQueue = task.catch(() => {});
  return task;
}

async function requestBpm(artist, title) {
  if (!API_KEY()) {
    throw new Error("Missing GETSONGBPM_API_KEY");
  }

  if (!artist || !title) return "?";

  const url = new URL("https://api.getsong.co/search/");
  url.searchParams.set("api_key", API_KEY());
  url.searchParams.set("type", "both");
  url.searchParams.set("lookup", `song:${title} artist:${artist}`);
  url.searchParams.set("limit", "1");

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: "error" });

    if (!res.ok) {
      console.error("GetSongBPM error:", res.status);
      return null;
    }

    const data = await res.json();

    const results =
      Array.isArray(data?.search) ? data.search :
      Array.isArray(data?.songs) ? data.songs :
      Array.isArray(data?.results) ? data.results :
      [];

    const bpm = Number(results[0]?.tempo);
    return Number.isFinite(bpm) && bpm > 0 ? bpm : "?";
  } catch (err) {
    console.error("GetSongBPM fetch failed");
    return null;
  }
}

function renderBacklink() {
  return `
    <div class="footer">
      Data provided by
      <a href="https://getsongbpm.com" target="_blank">GetSongBPM</a>
    </div>
  `;
}

function buildCsv(headers, rows) {
  const finalHeaders = [...headers];

  if (!finalHeaders.includes("bpm")) finalHeaders.push("bpm");

  if (!finalHeaders.includes("alternate_bpm")) finalHeaders.push("alternate_bpm");

  if (!finalHeaders.includes("status")) {
    finalHeaders.push("status");
  }

  const lines = [
    finalHeaders.map(csvEscape).join(","),
    ...rows.map(row =>
      finalHeaders.map(header => csvEscape(header === "alternate_bpm" ? alternateBpm(row.bpm) : row[header] ?? "")).join(",")
    )
  ];

  return lines.join("\n");
}

app.get("/", (req, res) => {
  res.send(`
    <html>
      <head>
        <title>BPM CSV Lookup</title>
        <style>
          body { font-family: Arial; margin: 40px; }
          input, button { font-size: 16px; margin-top: 10px; }
          .footer { margin-top: 40px; font-size: 14px; color: #555; }
        </style>
      </head>
      <body>
        <h1>BPM CSV Lookup</h1>
        <p>Upload CSV with columns: artist, album, title, bpm</p>

        <form action="/upload" method="post" enctype="multipart/form-data">
          <input type="file" name="csvFile" accept=".csv" required />
          <br />
          <button type="submit">Upload</button>
        </form>

        ${renderBacklink()}
      </body>
    </html>
  `);
});

app.post("/upload", upload.single("csvFile"), async (req, res) => {
  if (!req.file) {
    return res.status(400).send("No file uploaded");
  }

  const csvText = req.file.buffer.toString("utf8");

  if (jobs.size >= MAX_JOBS) return res.status(429).send("Job capacity reached. Try again later.");
  let records;
  try {
    records = parse(csvText, { columns: true, bom: true, skip_empty_lines: true, trim: true, max_record_size: 16384 });
  } catch {
    return res.status(400).send("Invalid CSV file");
  }
  if (!records.length || records.length > MAX_ROWS) return res.status(400).send("CSV must contain 1 to 10000 rows");
  const keys = Object.keys(records[0]);
  if (!keys.includes("artist") || !["title", "song", "song name"].some(key => keys.includes(key))) return res.status(400).send("CSV requires artist and title columns");

  const headers = Object.keys(records[0] ?? {});

  const jobId = crypto.randomUUID();

  const job = {
    id: jobId,
    headers,
    total: records.length,
    processed: 0,
    found: 0,
    failed: 0,
    remainingLookups: records.filter(row => !hasExistingBpm(row.bpm)).length,
    lookupCount: 0,
    lookupMs: 0,
    done: false,
    error: "",
    results: [],
    csv: ""
  };

  jobs.set(jobId, job);

  processCsvJob(job, records).catch(err => {
    job.error = "Processing stopped unexpectedly. Download the partial results.";
    job.csv = buildCsv(job.headers, [...job.results, ...records.slice(job.processed)]);
    job.finishedAt = Date.now();
    job.done = true;
  });

  res.redirect(`/job/${jobId}`);
});

app.get("/job/:jobId", (req, res) => {
  const job = jobs.get(req.params.jobId);

  if (!job) {
    return res.status(404).send("Job not found");
  }

  res.send(`
    <html>
      <head>
        <title>BPM Results</title>
        <style>
          body { font-family: Arial; margin: 40px; }
          table { border-collapse: collapse; width: 100%; margin-top: 20px; }
          th, td { border: 1px solid #ccc; padding: 8px; }
          th { background: #f2f2f2; }
          th:nth-child(4), td:nth-child(4), th:nth-child(5), td:nth-child(5) { text-align: center; }
          .footer { margin-top: 30px; font-size: 14px; color: #555; }
          .status { margin-top: 15px; font-weight: bold; }
          #downloadLink { display: none; margin-top: 20px; font-weight: bold; }
        </style>
      </head>
      <body>
        <h1>BPM Results</h1>

        <div class="status" id="status">Starting...</div>

        <a id="downloadLink" href="/download/${job.id}">Download updated CSV</a>

        <table>
          <thead>
            <tr>
              <th>Artist</th>
              <th>Album</th>
              <th>Title</th>
              <th>BPM</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody id="resultsBody"></tbody>
        </table>

        <br />
        <a href="/">Upload another file</a>

        ${renderBacklink()}

        <script>
          const jobId = ${JSON.stringify(job.id)};
          let lastRendered = 0;

          let failures = 0;
          async function pollStatus() {
            const status = document.getElementById("status");
            try {
              const res = await fetch("/status/" + jobId + "?offset=" + lastRendered, { cache: "no-store" });
              if (res.status === 404) {
                status.textContent = "Job expired or server restarted.";
                return;
              }
              if (!res.ok) throw new Error("Status unavailable");
              const job = await res.json();
              renderRows(job.results);
              lastRendered += job.results.length;
              failures = 0;
              status.textContent = "Processed " + job.processed + " of " + job.total +
                " (" + Math.floor(100 * job.processed / job.total) + "%)" +
                " | BPM found: " + job.found + " | Lookup errors: " + job.failed +
                (job.done ? (job.error ? " | " + job.error : " | Done") :
                  " | Estimated remaining: " + Math.ceil(job.etaSeconds / 60) + " min");
              if (job.done && lastRendered >= job.processed) {
                document.getElementById("downloadLink").style.display = "inline-block";
                if (job.error) document.getElementById("downloadLink").textContent = "Download partial results";
                return;
              }
              setTimeout(pollStatus, 1000);
            } catch {
              failures++;
              status.textContent = "Connection interrupted. Retrying...";
              setTimeout(pollStatus, Math.min(30000, 1000 * 2 ** Math.min(failures, 5)));
            }
          }

          function renderRows(rows) {
            const tbody = document.getElementById("resultsBody");

            tbody.insertAdjacentHTML("beforeend", rows.map(r => \`
              <tr>
                <td>\${escapeHtml(r.artist)}</td>
                <td>\${escapeHtml(r.album)}</td>
                <td>\${escapeHtml(r.title || r.song || r["song name"])}</td>
                <td>\${escapeHtml(r.alternate_bpm === "" ? r.bpm : r.bpm + " or " + r.alternate_bpm)}</td>
                <td>\${escapeHtml(r.status)}</td>
              </tr>
            \`).join(""));
          }

          function escapeHtml(value) {
            return String(value ?? "")
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;")
              .replaceAll('"', "&quot;")
              .replaceAll("'", "&#039;");
          }

          pollStatus();
        </script>
      </body>
    </html>
  `);
});

app.get("/status/:jobId", (req, res) => {
  const job = jobs.get(req.params.jobId);

  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  const offset = Number(req.query.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > job.processed) return res.status(400).json({ error: "Invalid offset" });
  res.set("Cache-Control", "no-store");
  res.json({
    id: job.id,
    total: job.total,
    processed: job.processed,
    found: job.found,
    done: job.done,
    error: job.error,
    failed: job.failed,
    etaSeconds: job.done ? 0 : job.remainingLookups * (job.lookupCount ? job.lookupMs / job.lookupCount : 2000 * Math.max(1, [...jobs.values()].filter(j => !j.done).length)) / 1000,
    results: job.results.slice(offset, offset + 500).map(row => ({ artist: row.artist, album: row.album, title: row.title || row.song || row["song name"], bpm: row.bpm, alternate_bpm: alternateBpm(row.bpm), status: row.status }))
  });
});

app.get("/download/:jobId", (req, res) => {
  const job = jobs.get(req.params.jobId);

  if (!job) {
    return res.status(404).send("Job not found");
  }

  if (!job.csv) {
    return res.status(400).send("CSV is not ready yet");
  }

  res.setHeader("Content-Type", "text/csv");
  res.setHeader(
    "Content-Disposition",
    'attachment; filename="updated-bpm-results.csv"'
  );

  res.send(job.csv);
});

async function processCsvJob(job, records) {
  for (const row of records) {
    const artist = clean(row.artist);
    const album = clean(row.album);
    const title = clean(row.title || row.song || row["song name"]);
    const existingBpm = clean(row.bpm);
    const existingStatus = clean(row.status);

    const updatedRow = { ...row };

    let bpm = existingBpm;
    let status = existingStatus;

    if (hasExistingBpm(existingBpm)) {
      // 🔹 Skip API call, preserve existing data
      status = existingStatus || "skipped";
    } else {
      // 🔹 Call API only if BPM missing
      const started = Date.now();
      bpm = await lookupBpm(artist, title);
      job.lookupMs += Date.now() - started;
      job.lookupCount++;
      job.remainingLookups--;
      if (bpm === null) {
        bpm = "?";
        status = "lookup error";
        job.failed++;
      } else {
        status = bpm === "?" ? "not found" : "found";
      }

      if (status === "found") {
        job.found++;
      }


    }

    updatedRow.bpm = bpm;
    updatedRow.status = status;

    job.results.push(updatedRow);
    job.processed++;


  }

  // ✅ Final CSV build (always happens)
  job.csv = buildCsv(job.headers, job.results);
  job.finishedAt = Date.now();
    job.done = true;
}

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).send("Upload exceeds allowed limits");
  console.error("Request failed");
  res.status(500).send("Request failed");
});

export { app, alternateBpm, buildCsv, hasExistingBpm, requestBpm, lookupBpm };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  app.listen(PORT, "127.0.0.1", () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
}