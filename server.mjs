import http from "node:http";
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const PORT = Number(process.env.PORT || 8000);
const WORKER_SECRET = (process.env.WORKER_SECRET || "").trim();
const MAX_CONCURRENT = Math.max(1, Math.min(3, Number(process.env.MAX_CONCURRENT || 2)));
const MAX_BODY_BYTES = 1_500_000;
const MAX_OUTPUT_BYTES = 200_000;

const PY_PKGS_DIR = path.join(os.tmpdir(), "ayu-py-pkgs");
const MAX_CACHED_PY_PKGS = 35;

const PREINSTALLED_PY_PKGS = new Set([
  "numpy",
  "pandas",
  "matplotlib",
  "requests",
  "sympy",
  "pillow",
  "pil",
  "beautifulsoup4",
  "bs4",
  "pyyaml",
  "yaml",
  "tabulate",
]);

// Skip heavy ML/native packages on 512MB Koyeb so VtAi auto-falls back to HF 16GB
const HEAVY_PY_PKGS = new Set([
  "torch",
  "torchvision",
  "torchaudio",
  "tensorflow",
  "tensorflow-cpu",
  "keras",
  "transformers",
  "diffusers",
  "jax",
  "jaxlib",
  "opencv-python",
  "opencv-python-headless",
  "opencv-contrib-python",
  "scipy",
  "scikit-learn",
  "sklearn",
  "spacy",
  "paddlepaddle",
  "xgboost",
  "lightgbm",
  "catboost",
  "playwright",
]);

const installedPySpecs = new Set();
let pipQueue = Promise.resolve();
let activeJobs = 0;

function isAuthorized(req) {
  if (!WORKER_SECRET) return true;
  const header = String(req.headers["x-worker-key"] || "");
  const a = Buffer.from(header);
  const b = Buffer.from(WORKER_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Payload too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function sanitizeRelPath(raw) {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.includes("\0") || clean.split("/").some((p) => p === ".." || p === ".")) {
    return null;
  }
  return clean;
}

function runCommand(cmd, args, { cwd, stdin = "", timeoutMs = 5000, memoryCapKb = 0, extraEnv = {} }) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const env = {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: cwd,
      ...extraEnv,
    };

    const useShell = memoryCapKb > 0;
    const child = useShell
      ? spawn("sh", ["-c", `ulimit -v ${memoryCapKb} -f 10240 2>/dev/null; exec "$@"`, "--", cmd, ...args], {
          cwd,
          env,
        })
      : spawn(cmd, args, { cwd, env });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += d.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += d.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stderr.length);
    });

    if (stdin) {
      child.stdin.write(stdin);
    }
    child.stdin.end();

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: err.message, exitCode: 1, timedOut: false, durationMs: Date.now() - start });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr: timedOut ? `${stderr}\nExecution timed out after ${timeoutMs}ms.`.trim() : stderr,
        exitCode: timedOut ? 124 : (code ?? 0),
        timedOut,
        durationMs: Date.now() - start,
      });
    });
  });
}

function parseLightweightRequirements(content) {
  const specs = [];
  for (const rawLine of String(content || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line || line.startsWith("-")) continue;
    if (!/^[a-zA-Z0-9._-]+(\s*(==|>=|<=|~=|!=|>|<)\s*[a-zA-Z0-9._+*!-]+)?$/.test(line)) continue;
    const pkgName = line.split(/[=<>!~\s]/)[0].toLowerCase().replace(/_/g, "-");
    if (PREINSTALLED_PY_PKGS.has(pkgName) || HEAVY_PY_PKGS.has(pkgName)) continue;
    specs.push({ spec: line.replace(/\s+/g, ""), key: pkgName });
    if (specs.length >= 6) break;
  }
  return specs;
}

async function ensurePythonRequirements(fileList) {
  const reqFile = fileList.find((f) => sanitizeRelPath(f?.path) === "requirements.txt");
  if (!reqFile || typeof reqFile.content !== "string") return;

  const wanted = parseLightweightRequirements(reqFile.content);
  const missing = wanted.filter((item) => !installedPySpecs.has(item.key));
  if (!missing.length || installedPySpecs.size >= MAX_CACHED_PY_PKGS) return;

  const task = pipQueue.then(async () => {
    const stillMissing = missing.filter((item) => !installedPySpecs.has(item.key));
    if (!stillMissing.length || installedPySpecs.size >= MAX_CACHED_PY_PKGS) return;
    await mkdir(PY_PKGS_DIR, { recursive: true });
    const res = await runCommand(
      "python3",
      [
        "-m",
        "pip",
        "install",
        "--no-cache-dir",
        "--prefer-binary",
        "--disable-pip-version-check",
        "--no-input",
        "--target",
        PY_PKGS_DIR,
        ...stillMissing.map((x) => x.spec),
      ],
      {
        cwd: PY_PKGS_DIR,
        timeoutMs: 18_000,
        extraEnv: {
          PIP_BREAK_SYSTEM_PACKAGES: "1",
          PIP_NO_CACHE_DIR: "1",
        },
      },
    );
    if (res.exitCode === 0) {
      for (const item of stillMissing) installedPySpecs.add(item.key);
    }
  });

  pipQueue = task.catch(() => undefined);
  await task.catch(() => undefined);
}

async function executeCode({ entryFile, files, stdin = "", timeoutMs = 5000 }) {
  const safeEntry = sanitizeRelPath(entryFile);
  if (!safeEntry) throw new Error("Valid entryFile is required.");
  const clampedTimeout = Math.max(1000, Math.min(10_000, Number(timeoutMs) || 5000));

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "ayu-run-"));
  try {
    const fileList = Array.isArray(files) ? files.slice(0, 60) : [];
    for (const f of fileList) {
      const rel = sanitizeRelPath(f?.path);
      if (!rel || typeof f?.content !== "string") continue;
      const full = path.join(tempDir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, f.content, "utf8");
    }

    const entryPath = path.join(tempDir, safeEntry);
    const ext = path.extname(safeEntry).toLowerCase();

    // 1. C -> Ultra-fast TinyCC (tcc) first, auto-fallback to low-memory gcc
    if (ext === ".c") {
      const binPath = path.join(tempDir, "__main_bin");
      let compilerUsed = "tcc";
      let compile = await runCommand("tcc", [entryPath, "-o", binPath, "-lm"], {
        cwd: tempDir,
        timeoutMs: 4000,
      });

      if (compile.exitCode !== 0) {
        compilerUsed = "gcc";
        compile = await runCommand(
          "gcc",
          ["-O0", "--param", "ggc-min-expand=10", "--param", "ggc-min-heapsize=16384", entryPath, "-o", binPath, "-lm"],
          { cwd: tempDir, timeoutMs: 8000 },
        );
      }

      if (compile.exitCode !== 0) {
        return { ...compile, compiler: compilerUsed, worker: "koyeb" };
      }
      const run = await runCommand(binPath, [], {
        cwd: tempDir,
        stdin,
        timeoutMs: clampedTimeout,
        memoryCapKb: 262_144,
      });
      return { ...run, compiler: compilerUsed, worker: "koyeb" };
    }

    // 2. C++ -> Low-memory g++ (-O0 + low GC heap params for 512 MB RAM safety)
    if ([".cpp", ".cc", ".cxx", ".c++"].includes(ext)) {
      const binPath = path.join(tempDir, "__main_bin");
      const compile = await runCommand(
        "g++",
        ["-O0", "-std=c++17", "--param", "ggc-min-expand=10", "--param", "ggc-min-heapsize=16384", entryPath, "-o", binPath],
        { cwd: tempDir, timeoutMs: 9000 },
      );
      if (compile.exitCode !== 0) {
        return { ...compile, compiler: "g++", worker: "koyeb" };
      }
      const run = await runCommand(binPath, [], {
        cwd: tempDir,
        stdin,
        timeoutMs: clampedTimeout,
        memoryCapKb: 262_144,
      });
      return { ...run, compiler: "g++", worker: "koyeb" };
    }

    // 3. Python (pre-installed libs + cached lightweight requirements.txt packages)
    if (ext === ".py") {
      await ensurePythonRequirements(fileList);
      const run = await runCommand("python3", ["-u", entryPath], {
        cwd: tempDir,
        stdin,
        timeoutMs: clampedTimeout,
        extraEnv: {
          PYTHONPATH: `${PY_PKGS_DIR}:${tempDir}`,
          MPLBACKEND: "Agg",
          PYTHONDONTWRITEBYTECODE: "1",
        },
      });
      return { ...run, compiler: "python3", worker: "koyeb" };
    }

    // 4. JavaScript
    if ([".js", ".mjs", ".cjs"].includes(ext)) {
      const run = await runCommand("node", [entryPath], {
        cwd: tempDir,
        stdin,
        timeoutMs: clampedTimeout,
      });
      return { ...run, compiler: "node", worker: "koyeb" };
    }

    return { stdout: "", stderr: `Unsupported extension for secondary worker: ${ext}`, exitCode: 1, timedOut: false, durationMs: 0 };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return sendJson(res, 200, {
      ok: true,
      activeJobs,
      maxConcurrent: MAX_CONCURRENT,
      compilers: ["tcc", "gcc", "g++", "python3", "node"],
      preinstalledPython: Array.from(PREINSTALLED_PY_PKGS),
      cachedPythonPackages: Array.from(installedPySpecs),
    });
  }

  if (req.method === "POST" && req.url === "/execute") {
    if (!isAuthorized(req)) return sendJson(res, 401, { error: "Unauthorized worker key." });
    if (activeJobs >= MAX_CONCURRENT) {
      return sendJson(res, 503, { error: "Secondary worker busy.", activeJobs, maxConcurrent: MAX_CONCURRENT });
    }

    activeJobs += 1;
    try {
      const body = await readJsonBody(req);
      const result = await executeCode(body);
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 400, { error: err instanceof Error ? err.message : "Execution failed." });
    } finally {
      activeJobs = Math.max(0, activeJobs - 1);
    }
  }

  sendJson(res, 404, { error: "Not found." });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[ayu-worker] listening on :${PORT} (maxConcurrent=${MAX_CONCURRENT})`);
});
