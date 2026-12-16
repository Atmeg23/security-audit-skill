"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function withWorktreeSnapshot(root, files, missing, review) {
  if (process.platform !== "linux" || !fs.existsSync("/proc/self/fd")) {
    throw new Error("WORKTREE review requires Linux with /proc/self/fd; review a commit or use a Linux environment");
  }
  if (files.length > 20000) throw new Error("WORKTREE snapshot exceeds 20000 paths; review a commit");
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), "audit-worktree-"));
  try {
    const result = spawnSync("python3", ["-I", path.join(__dirname, "worktree-snapshot.py"), root, destination], {
      encoding: "utf8", input: JSON.stringify({ files, missing }), timeout: 120000, maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error?.code === "ENOENT") throw new Error("WORKTREE review requires Python 3; review a commit or install Python 3");
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || "WORKTREE snapshot failed");
    return review(destination, new Set(JSON.parse(result.stdout)));
  } finally { fs.rmSync(destination, { recursive: true, force: true }); }
}

module.exports = { withWorktreeSnapshot };
