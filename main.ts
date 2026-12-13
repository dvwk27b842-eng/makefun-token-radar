// Token radar entry (Node 22, standard library only): radar-2.
//
// Reads the sealed DefiLlama snapshot from /input/snapshot.json (or
// --input <file|dir>), scores every pre-token protocol with the
// category-calibrated model in lib/model.ts, writes the ranked board to
// /output/board.json, and copies this repository's dashboard/ and
// screenshots/ to /output. Last, it writes /output/dossier.json, the
// summary the judge reads, with the vendored make.fun library.
//
// The dashboard is a static page, no framework and no network:
// dashboard/index.html, dashboard/app.css and dashboard/app.js read
// /output/data.js, which this program writes from the same board.
//
// Outside the grader's container, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBoard, MODEL_VERSION, type BoardBuild, type Snapshot } from "./lib/model.ts";
import { buildDossier } from "./vendor/makefun-board.ts";

const here = fileURLToPath(new URL(".", import.meta.url));

/** The scorer's own caps: the text cap shapes the bytes, the rest refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DOSSIER_MAX_BYTES = 1_572_864;

/** --name <value> out of the arguments, or the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const withEquals = process.argv.find((a) => a.startsWith(`--${name}=`));
  return withEquals === undefined ? fallback : withEquals.slice(name.length + 3);
}

const inputArg = arg("input", "/input");
const inputFile = inputArg.endsWith(".json") ? inputArg : join(inputArg, "snapshot.json");
if (!existsSync(inputFile)) {
  process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
  process.exit(2);
}
const out = arg("output", process.env.MAKEFUN_OUTPUT_DIR ?? "/output");

function parseSnapshot(text: string): Snapshot {
  const data = JSON.parse(text) as Snapshot;
  if (typeof data.as_of !== "string" || typeof data.floor_usd !== "number" || !Array.isArray(data.protocols) || !Array.isArray(data.watchlist)) {
    throw new Error("snapshot is not the shape input/README.md describes");
  }
  return data;
}

const snapshot = parseSnapshot(readFileSync(inputFile, "utf8"));
const built: BoardBuild = buildBoard(snapshot);

/** Every gate row the program can check before the server does. */
function boardIssue(b: BoardBuild, snapshot: Snapshot): string | null {
  const rows = b.rows;
  if (rows.length < 100 || rows.length > 4000) return `board holds ${rows.length} rows, the gate takes 100 to 4000`;
  const slugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const r of rows) {
    if (!slugs.has(r.slug)) return `board invents a protocol the snapshot does not carry: ${r.slug}`;
    if (seen.has(r.slug)) return `board repeats slug ${r.slug}`;
    seen.add(r.slug);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd < 1 || r.implied_value_usd > 100_000_000_000_000) {
      return `row ${r.slug} has an implied value outside the gate`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `row ${r.slug} has ${r.farm_steps.length} farm steps, the gate takes 3 to 12`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `row ${r.slug} has a farm step of ${t.length} characters, the gate takes 20 to 600`;
    }
  }
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.rank !== i + 1) return `row ${rows[i]!.slug} is ranked ${rows[i]!.rank} at position ${i + 1}`;
    if (i > 0 && rows[i]!.implied_value_usd > rows[i - 1]!.implied_value_usd) {
      return `board is not sorted by implied value at rank ${rows[i]!.rank}`;
    }
  }
  if (new Set(rows.map((r) => r.implied_value_usd)).size < 2) return "every row has the same implied value";
  for (const slug of snapshot.watchlist) {
    if (!seen.has(slug)) return `watchlist slug ${slug} is missing from the board`;
  }
  return null;
}

const issue = boardIssue(built, snapshot);
if (issue !== null) {
  process.stderr.write(`token radar: the model wrote a board the gate refuses: ${issue}\n`);
  process.exit(1);
}

function dataScript(b: BoardBuild, snapshot: Snapshot): string {
  const data = {
    model: MODEL_VERSION,
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    counts: b.counts,
    calibration: {
      global: { n: b.calibration.globalN, median: b.calibration.globalMedian, p25: b.calibration.globalP25, p75: b.calibration.globalP75 },
      by_category: b.calibration.byCategory,
    },
    rows: b.rows,
    live: b.live,
    excluded: b.excluded,
    gray: b.gray,
  };
  return `window.RADAR=${JSON.stringify(data)};\n`;
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "board.json"), `${JSON.stringify({ rows: built.rows })}\n`);
writeFileSync(join(out, "data.js"), dataScript(built, snapshot));

/** Copy one directory's regular files into `to`, skipping names that start with a dot. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith(".")) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dashboardFiles = copyFiles(join(here, "dashboard"), join(out, "dashboard"));
const shots = copyFiles(join(here, "screenshots"), join(out, "screenshots"));
if (shots.length < 3) {
  process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? "" : "s"}: hand in 3, the board, a detail view and a filtered view\n`);
  process.exit(1);
}
for (const name of shots) {
  if (!IMAGE_NAME.test(name)) {
    process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
    process.exit(1);
  }
}

// The dossier is written last: the scorer rebuilds it from this /output and compares bytes.
const dossier = buildDossier(out, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS });
if (dossier.length > DOSSIER_MAX_BYTES) {
  process.stderr.write(`token radar: dossier is ${dossier.length} bytes, the gate takes at most ${DOSSIER_MAX_BYTES}\n`);
  process.exit(1);
}
writeFileSync(join(out, "dossier.json"), dossier);

process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${built.rows.length} rows scored (${built.counts.early} early, ${built.counts.live} live set aside, ${built.counts.excluded} excluded, ${built.counts.gray} gray-zone)\n` +
    `token radar: wrote ${join(out, "board.json")}, ${join(out, "data.js")}, ${join(out, "dashboard")} (${dashboardFiles.length} files), ${join(out, "screenshots")} (${shots.length} images) and ${join(out, "dossier.json")} (${dossier.length} bytes)\n`,
);
