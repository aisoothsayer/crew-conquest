// Builds Crew Conquest for Danny's website: the browser game, its pages and
// the Worker, all with one build id so the two sides always match.
//   node site/build.mjs            full build into site/dist
//   node site/build.mjs --worker   only the Worker, over an earlier build
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const game = path.join(here, "../game");
const runtime = path.join(here, "../crew-runtime");
const dist = path.join(here, "dist");
const config = JSON.parse(readFileSync(path.join(here, "wrangler.json")));
const base = config.vars.CREW_BASE;
const pages = path.join(dist, "assets", base);
// The pages go inside the Worker, not with the files: files are handed out
// before the Worker can check whether the game is open.
const doors = path.join(dist, "pages");
const require = createRequire(path.join(game, "package.json"));
const commit =
  process.env.GIT_COMMIT ??
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: here }).toString().trim();
if (!/^[0-9a-f]{40}$/.test(commit)) throw Error("A full commit id is needed.");
// Windows cannot start npm's .cmd files without a shell.
const run = (file, args, env) =>
  execFileSync(process.execPath, [path.join(game, file), ...args], {
    cwd: game,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });

if (!process.argv.includes("--worker")) {
  run("node_modules/vite/bin/vite.js", ["build"], {
    CREW_TWITCH_ONLY: "true",
    CREW_BASE: base,
    GIT_COMMIT: commit,
    GAME_ENV: "dev",
    API_DOMAIN: "",
    CDN_BASE: "",
  });
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(pages, { recursive: true });
  mkdirSync(doors, { recursive: true });
  for (const part of ["_assets", "assets"])
    cpSync(path.join(game, "static", part), path.join(pages, part), {
      recursive: true,
    });
  for (const file of ["crew-license.txt", "crew-notices.txt"])
    cpSync(path.join(game, "static", file), path.join(pages, file));

  const assets = JSON.parse(
    readFileSync(path.join(game, "static/asset-manifest.json")),
  );
  const asset = (name) => base + assets[name];
  const values = {
    cluster: JSON.stringify({
      a: { host: new URL(config.vars.CREW_ORIGIN).host, numWorkers: 1 },
    }),
    instanceLetter: '"a"',
    instanceId: '"crew-conquest"',
    gitCommit: JSON.stringify(commit),
    assetManifest: JSON.stringify(assets),
    cdnBase: JSON.stringify(base),
    cdnBaseRaw: base,
    gameEnv: '"dev"',
    turnstileSiteKey: '""',
    jwtAudience: '"danny-crew-conquest"',
    manifestHref: asset("manifest.json"),
    faviconHref: asset("images/Favicon.svg"),
    gameplayScreenshotUrl: asset("images/GameplayScreenshot.png"),
    backgroundImageUrl: asset("images/background.webp"),
    desktopLogoImageUrl: "",
    mobileLogoImageUrl: "",
  };
  const ejs = require("ejs");
  writeFileSync(
    path.join(doors, "app.html"),
    ejs.render(
      readFileSync(path.join(game, "static/index.html"), "utf8"),
      values,
    ),
  );
  // The match view and the host window are the old server's own pages, with
  // their addresses moved under the website.
  const move = (text) =>
    text
      .replaceAll("'/crew-api/", `'${base}/crew-api/`)
      .replaceAll('"/crew.html"', '"/crew-conquest"')
      .replaceAll('"/watch/current"', `"${base}/watch/current"`)
      .replaceAll('"/host-control.js"', `"${base}/host-control.js"`)
      .replaceAll(
        "/auth/login?returnTo=%2Fhost-control",
        `${base}/auth/login?returnTo=${encodeURIComponent(base + "/host-control")}`,
      )
      .replaceAll("frame.src=match.path", `frame.src='${base}'+match.path`);
  for (const [from, to] of [
    ["watch.html", "watch.html"],
    ["host-control.html", "host-control.html"],
    ["host-control-client.js", "host-control.js"],
  ])
    writeFileSync(
      path.join(to.endsWith(".html") ? doors : pages, to),
      move(readFileSync(path.join(runtime, from), "utf8")),
    );
  writeFileSync(
    path.join(dist, "assets/_headers"),
    ["_assets", "assets"]
      .map(
        (d) =>
          `${base}/${d}/*\n  Cache-Control: public, max-age=31536000, immutable\n`,
      )
      .join(""),
  );
}

const manifest = path.join(game, "static/asset-manifest.json");
if (!existsSync(manifest)) throw Error("Run the full build once first.");
const local = (name) => path.join(here, "worker", name);
const swaps = [
  [/\/Logger$/, local("logger.ts")],
  [/\/WinnerReplay$/, local("winner-replay.ts")],
  [/\/CrewPlacementTerrain$/, local("terrain.ts")],
  [/^ws$/, local("socket.ts")],
  [/^crew-asset-manifest$/, manifest],
  ...["app", "host-control", "watch"].map((name) => [
    new RegExp(`^crew-page-${name}$`),
    path.join(doors, name + ".html"),
  ]),
];
const result = await require("esbuild").build({
  entryPoints: [local("index.ts")],
  outfile: path.join(dist, "worker/index.js"),
  bundle: true,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "import"],
  target: "es2022",
  minifySyntax: true,
  loader: { ".html": "text" },
  external: ["cloudflare:*", "node:*"],
  tsconfig: path.join(game, "tsconfig.json"),
  nodePaths: [path.join(game, "node_modules")],
  define: { "process.env.GIT_COMMIT": JSON.stringify(commit) },
  metafile: true,
  logLevel: "warning",
  plugins: [
    {
      name: "crew-swaps",
      setup(build) {
        for (const [filter, file] of swaps)
          build.onResolve({ filter }, () => ({ path: file }));
        build.onResolve({ filter: /^(crypto|events|buffer|util)$/ }, (a) => ({
          path: "node:" + a.path,
          external: true,
        }));
      },
    },
  ],
});
const size = Object.values(result.metafile.outputs)[0].bytes;
console.log(
  `Crew Conquest ${commit.slice(0, 7)}: Worker ${Math.round(size / 1024)} KB`,
);
