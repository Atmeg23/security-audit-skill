"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FILE_BYTES = 16 * 1024 * 1024;
const TOTAL_BYTES = 512 * 1024 * 1024;
const FILE_COUNT = 20000;
const DIR_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
// Linux O_PATH opens a reference without opening the underlying file for I/O.
const PATH_FLAGS = 0x200000 | fs.constants.O_NOFOLLOW;
const fdPath = (fd) => `/proc/self/fd/${fd}`;

function captureFile(rootFd, relative, destination, remaining, links) {
  const parts = relative.split("/");
  if (parts.some((part) => !part || part === "." || part === "..") || relative.includes("\uFFFD")) {
    throw new Error("unsupported path in working tree");
  }
  const name = parts.pop();
  const opened = [];
  let parent = rootFd;
  try {
    for (const part of parts) {
      parent = fs.openSync(`${fdPath(parent)}/${part}`, DIR_FLAGS);
      opened.push(parent);
    }
    const source = `${fdPath(parent)}/${name}`;
    const handle = fs.openSync(source, PATH_FLAGS);
    opened.push(handle);
    const stat = fs.fstatSync(handle);
    const output = path.join(destination, relative);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    if (stat.isSymbolicLink()) {
      links.push([fs.readlinkSync(source), output]);
      return 0;
    }
    if (!stat.isFile()) throw new Error("not a regular file or symlink (review submodules as separate repositories)");
    const ceiling = Math.min(FILE_BYTES, remaining);
    if (stat.size > ceiling) throw new Error(`snapshot byte limit exceeded (${ceiling} bytes remaining for this file)`);
    const input = fs.openSync(fdPath(handle), "r");
    opened.push(input);
    const outputFd = fs.openSync(output, "wx", stat.mode & 0o111 ? 0o700 : 0o600);
    opened.push(outputFd);
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, ceiling + 1));
    let size = 0;
    for (;;) {
      const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, ceiling - size + 1), null);
      if (count === 0) break;
      size += count;
      if (size > ceiling) throw new Error(`snapshot byte limit exceeded (${ceiling} bytes remaining for this file)`);
      let written = 0;
      while (written < count) written += fs.writeSync(outputFd, buffer, written, count - written);
    }
    return size;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`cannot snapshot ${JSON.stringify(relative)}: ${error.message}`);
  } finally {
    for (const fd of opened.reverse()) fs.closeSync(fd);
  }
}

function withWorktreeSnapshot(root, files, review) {
  if (process.platform !== "linux" || !fs.existsSync("/proc/self/fd")) {
    throw new Error("WORKTREE review requires Linux with /proc/self/fd; review a commit or use a Linux environment");
  }
  if (files.length > FILE_COUNT) throw new Error(`WORKTREE snapshot exceeds ${FILE_COUNT} paths; review a commit`);
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), "audit-worktree-"));
  try {
    const rootFd = fs.openSync(root, DIR_FLAGS);
    const captured = new Set();
    const links = [];
    let remaining = TOTAL_BYTES;
    try {
      for (const file of files) {
        const bytes = captureFile(rootFd, file, destination, remaining, links);
        if (bytes === null) continue;
        captured.add(file);
        remaining -= bytes;
      }
    } finally { fs.closeSync(rootFd); }
    // Install links after all directories and regular files, so no snapshot write can traverse one.
    for (const [target, output] of links) fs.symlinkSync(target, output);
    return review(destination, captured);
  } finally { fs.rmSync(destination, { recursive: true, force: true }); }
}

module.exports = { withWorktreeSnapshot };
