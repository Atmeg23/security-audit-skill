"""Capture worktree files through pinned Linux descriptors before Git can read them."""

import json
import os
import stat
import sys
from contextlib import ExitStack
from pathlib import Path

FILE_BYTES = 16 * 1024 * 1024
TOTAL_BYTES = 512 * 1024 * 1024
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def open_fd(stack, name, flags, parent=None):
    fd = os.open(name, flags, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def state(fd):
    entry = os.fstat(fd)
    return entry.st_mtime_ns, entry.st_ctime_ns, entry.st_size


def capture(root_fd, root, relative, destination, known_missing, remaining, links):
    parts = relative.split("/")
    if any(part in ("", ".", "..") for part in parts) or "\ufffd" in relative:
        raise ValueError("unsupported path in working tree")
    with ExitStack() as stack:
        parent = root_fd
        try:
            for part in parts[:-1]:
                parent = open_fd(stack, part, DIR_FLAGS, parent)
            handle = open_fd(stack, parts[-1], os.O_PATH | os.O_NOFOLLOW, parent)
        except FileNotFoundError:
            if known_missing:
                return None
            raise ValueError("file disappeared after Git listed it") from None
        if known_missing:
            raise ValueError("file appeared after Git listed it as deleted")
        descriptor = f"/proc/self/fd/{handle}"
        expected = os.path.join(root, relative)
        if os.readlink(descriptor) != expected:
            raise ValueError("opened file moved outside its expected path")
        entry = os.fstat(handle)
        output = destination / relative
        output.parent.mkdir(parents=True, exist_ok=True)
        if stat.S_ISLNK(entry.st_mode):
            # An empty relative path asks Linux readlinkat to read the O_PATH link itself.
            links.append((os.readlink("", dir_fd=handle), output))
            return 0
        if not stat.S_ISREG(entry.st_mode):
            raise ValueError("not a regular file or symlink (review submodules separately)")
        ceiling = min(FILE_BYTES, remaining)
        size = 0
        if entry.st_size > ceiling:
            raise ValueError(f"snapshot byte limit exceeded ({ceiling} bytes remaining for this file)")
        before = state(handle)
        with open(descriptor, "rb", buffering=0) as source, output.open("xb") as target:
            while chunk := source.read(min(65536, ceiling - size + 1)):
                size += len(chunk)
                if size > ceiling:
                    raise ValueError(f"snapshot byte limit exceeded ({ceiling} bytes remaining for this file)")
                target.write(chunk)
        if state(handle) != before or os.readlink(descriptor) != expected:
            raise ValueError("file changed while it was captured")
        output.chmod(0o700 if entry.st_mode & 0o111 else 0o600)
        return size


def main(root, destination):
    request = json.load(sys.stdin)
    missing = set(request["missing"])
    captured, links = [], []
    remaining = TOTAL_BYTES
    with ExitStack() as stack:
        root = os.path.realpath(root)
        root_fd = open_fd(stack, root, DIR_FLAGS)
        for relative in request["files"]:
            try:
                count = capture(root_fd, root, relative, destination, relative in missing, remaining, links)
            except (OSError, ValueError) as error:
                raise SystemExit(f"cannot snapshot {json.dumps(relative)}: {error}") from None
            if count is not None:
                captured.append(relative)
                remaining -= count
    # No destination writes traverse a symlink: install links only after all ordinary files and directories.
    for target, output in links:
        output.symlink_to(target)
    json.dump(captured, sys.stdout)


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]))
