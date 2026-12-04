import express from "express";
import multer from "multer";
import { parse } from "csv-parse/sync";

const app = express();
const upload = multer({ storage: multer.memoryStorage() });

const PORT = process.env.PORT;
const API_KEY = process.env.GETSONGBPM_API_KEY;

// -------------------- HELPERS --------------------

function clean(value) {
  return String(value ?? "").trim();
}

function hasExistingBpm(value) {
  const v = clean(value);
  return v !== "";
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// -------------------- API --------------------

async function lookupBpm(artist, title) {
  if (!API_KEY) {
    throw new Error("Missing GETSONGBPM_API_KEY");
  }

  if (!artist || !title) return "?";

  const url = new URL("https://api.getsong.co/search/");
  url.searchParams.set("type", "both");
  url.searchParams.set("lookup", `song:${title} artist:${artist}`);
  url.searchParams.set("limit", "1");

  try {
    const res = await fetch(url, {
      headers: {
        "X-API-KEY": API_KEY,
        "Accept": "application/json"
      }
    });

    if (!res.ok) return "?";

    const data = await res.json();

    const results =
      Array.isArray(data?.search) ? data.search :
      Array.isArray(data?.songs) ? data.songs :
      Array.isArray(data?.results) ? data.results :
      [];

    const bpm = Number(results[0]?.tempo);
    return Number.isFinite(bpm) ? bpm : "?";

  } catch {
    return "?";
  }
}

// -------------------- ROUTES --------------------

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

        <div class="footer">
          Data provided by 
          <a href="https://getsongbpm.com" target="_blank">
            GetSongBPM
          </a>
        </div>
      </body>
    </html>
  `);
});

app.post("/upload", upload.single("csvFile"), async (req, res) => {
  if (!req.file) {
    return res.status(400).send("No file uploaded");
  }

  const csvText = req.file.buffer.toString("utf8");

  const records = parse(csvText, {
    columns: true,
    skip_empty_lines: true,
    trim: true
  });

  const results = [];

  for (const row of records) {
    const artist = clean(row.artist);
    const album = clean(row.album);
    const title = clean(row.title || row.song || row["song name"]);
    const existingBpm = clean(row.bpm);

    let bpm = existingBpm;
    let status = "skipped";

    if (!hasExistingBpm(existingBpm)) {
      bpm = await lookupBpm(artist, title);
      status = bpm === "?" ? "not found" : "found";

      // ⏱️ Rate limit
      await sleep(2000);
    }

    results.push({ artist, album, title, bpm, status });
  }

  const rowsHtml = results.map(r => `
    <tr>
      <td>${escapeHtml(r.artist)}</td>
      <td>${escapeHtml(r.album)}</td>
      <td>${escapeHtml(r.title)}</td>
      <td>${escapeHtml(r.bpm)}</td>
      <td>${escapeHtml(r.status)}</td>
    </tr>
  `).join("");

  res.send(`
    <html>
      <head>
        <title>Results</title>
        <style>
          body { font-family: Arial; margin: 40px; }
          table { border-collapse: collapse; width: 100%; }
          th, td { border: 1px solid #ccc; padding: 8px; }
          th { background: #f2f2f2; }
          .footer { margin-top: 30px; font-size: 14px; color: #555; }
        </style>
      </head>
      <body>
        <h1>BPM Results</h1>

        <table>
          <tr>
            <th>Artist</th>
            <th>Album</th>
            <th>Title</th>
            <th>BPM</th>
            <th>Status</th>
          </tr>
          ${rowsHtml}
        </table>

        <br />
        <a href="/">Upload another file</a>

        <div class="footer">
          Data provided by 
          <a href="https://getsongbpm.com" target="_blank">
            GetSongBPM
          </a>
        </div>
      </body>
    </html>
  `);
});

// -------------------- START --------------------

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
