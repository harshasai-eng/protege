"""Runs one file operation inside the workspace sandbox.

Reads one JSON request from stdin and writes one JSON response to stdout.
Expected failures are responses. Anything else crashes with a traceback on
stderr and a non-zero exit, which the caller treats as an internal error.
"""

import base64
import errno
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading

MAX_EDGE = 2048
PNG_MODES = {"RGB", "RGBA", "L", "LA", "P"}

# The helper ships in the same runtime as ripgrep.
RIPGREP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "bin", "rg")
# Small enough that a full result, with its truncation note, stays under capToolOutput's limit, which refuses
# a search output whole rather than cutting it.
MAX_MATCHES = 100
MAX_FILES = 300
MAX_LINE_CHARS = 200
MAX_WARNING_BYTES = 4096
# A resource guard, not a context limit: capToolOutput decides what the model sees.
MAX_READ_BYTES = 1024 * 1024


class OperationError(Exception):
    """An expected failure with its response code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def read_file(request):
    """Returns lines offset..offset+limit-1 (1-based). Stops at the limit or EOF."""
    offset = request["offset"]
    limit = request["limit"]
    lines = []
    size = 0

    # newline="" keeps \r\n intact so a later edit can write the file back unchanged.
    with open(request["path"], encoding="utf-8", newline="") as file:
        for number, line in enumerate(file, start=1):
            if number < offset:
                continue

            size += len(line.encode("utf-8"))

            if size > MAX_READ_BYTES:
                raise OperationError(
                    "too_large", "The requested lines are over 1 MiB; request fewer lines"
                )

            lines.append(line)

            if len(lines) == limit:
                break

    return "".join(lines)


def write_file(request):
    """Creates or replaces a UTF-8 file, creating any missing parent folders. Never half-written."""
    parent = os.path.dirname(request["path"])

    if parent:
        try:
            os.makedirs(parent, exist_ok=True)
        except FileExistsError:
            # Part of the parent path is a file, not the target already existing.
            raise NotADirectoryError(parent)

    # Writing through a symlink replaces the file it points to and keeps the link.
    replace_file(os.path.realpath(request["path"]), request["content"])
    return None


def edit_file(request):
    """Replaces the single exact occurrence of oldText, following the file's line endings."""
    # Editing through a symlink changes the file it points to and keeps the link.
    target = os.path.realpath(request["path"])
    old = request["oldText"]
    new = request["newText"]

    with open(target, encoding="utf-8", newline="") as file:
        text = file.read()

    if "\r\n" in text:
        # Normalize first so text the model already sent with \r\n doesn't become \r\r\n.
        old = old.replace("\r\n", "\n").replace("\n", "\r\n")
        new = new.replace("\r\n", "\n").replace("\n", "\r\n")

    count = text.count(old)

    if count == 0:
        raise OperationError("no_match", "The text to replace was not found")

    if count > 1:
        raise OperationError(
            "ambiguous_match",
            f"The text to replace occurs {count} times; include more surrounding text",
        )

    replace_file(target, text.replace(old, new, 1))
    return None


def replace_file(target, content):
    """Writes a sibling temp file and renames it over target, so target is never half-written."""
    fd, temp = tempfile.mkstemp(dir=os.path.dirname(target), prefix=".protege-")

    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as file:
            file.write(content)

        try:
            mode = stat.S_IMODE(os.stat(target).st_mode)
        except FileNotFoundError:
            # Reading the umask requires setting it briefly in this one-operation process.
            mask = os.umask(0o077)
            os.umask(mask)
            mode = 0o666 & ~mask

        os.chmod(temp, mode)
        os.replace(temp, target)
    except BaseException:
        try:
            os.remove(temp)
        except FileNotFoundError:
            pass
        raise


def view_image(request):
    """Returns the image upright, at most MAX_EDGE px on its long edge, as JPEG or PNG without metadata."""
    # Imported here so text operations don't pay for loading Pillow.
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        image = Image.open(request["path"])
    except UnidentifiedImageError:
        raise OperationError("not_image", "File is not an image Protege can read")
    except Image.DecompressionBombError:
        raise OperationError("too_large", "Image has too many pixels")

    source_format = image.format

    # open() reads only the header; decoding is where truncated or damaged data fails.
    try:
        image.load()
    except OSError:
        raise OperationError("not_image", "Image data is truncated or damaged")

    image = ImageOps.exif_transpose(image)
    image.thumbnail((MAX_EDGE, MAX_EDGE))

    buffer = io.BytesIO()

    if source_format == "JPEG":
        if image.mode != "RGB":
            image = image.convert("RGB")
        image.save(buffer, format="JPEG", quality=85)
        media_type = "image/jpeg"
    else:
        if image.mode not in PNG_MODES:
            image = image.convert("RGBA")
        image.save(buffer, format="PNG")
        media_type = "image/png"

    return {
        "mediaType": media_type,
        "data": base64.b64encode(buffer.getvalue()).decode("ascii"),
        "width": image.width,
        "height": image.height,
    }


def search_files(request):
    """Returns up to MAX_MATCHES matching lines, sorted by path, skipping hidden and ignored files."""
    args = ["--json"]

    if request["ignoreCase"]:
        args.append("--ignore-case")

    if request["glob"] is not None:
        args += glob_arguments(request["glob"])

    # --regexp and -- keep a pattern or path starting with "-" from being read as a flag.
    args += ["--regexp", request["pattern"], *path_arguments(request["path"])]

    def parse(line):
        message = json.loads(line)

        if message["type"] != "match":
            return None

        data = message["data"]
        text = ripgrep_text(data["lines"]).rstrip("\r\n")

        if len(text) > MAX_LINE_CHARS:
            text = text[:MAX_LINE_CHARS] + "…"

        return {"path": ripgrep_text(data["path"]), "line": data["line_number"], "text": text}

    matches, truncated, warning = run_ripgrep(args, MAX_MATCHES, parse)
    return {"matches": matches, "truncated": truncated, "warning": warning}


def find_files(request):
    """Returns up to MAX_FILES paths matching a glob, sorted, skipping hidden and ignored files."""
    args = ["--files", *glob_arguments(request["pattern"]), *path_arguments(request["path"])]

    def parse(line):
        return line.decode("utf-8", "replace").rstrip("\n")

    paths, truncated, warning = run_ripgrep(args, MAX_FILES, parse)
    return {"paths": paths, "truncated": truncated, "warning": warning}


def glob_arguments(glob):
    """rg includes any file a --glob matches, even a hidden one. The later "!.*" wins, so hidden
    files and folders stay skipped. A .gitignore'd file the glob matches is still included."""
    return ["--glob", glob, "--glob", "!.*"]


def path_arguments(path):
    """None searches the current folder (the workspace root), so results stay relative to it."""
    if path is None:
        return []

    # Read the path the way rg will, so a missing or denied path gets its usual error
    # instead of an empty result. The sandbox allows stat on denied paths, so stat isn't enough.
    if os.path.isdir(path):
        os.listdir(path)
    else:
        open(path, "rb").close()

    return ["--", path]


def ripgrep_text(value):
    """rg's JSON gives text, or base64 bytes when the data isn't UTF-8."""
    if "text" in value:
        return value["text"]

    return base64.b64decode(value["bytes"]).decode("utf-8", "replace")


def run_ripgrep(args, limit, parse):
    """Runs rg and keeps at most limit parsed items. Returns (items, truncated, warning)."""
    # --sort path keeps results stable. --no-require-git applies .gitignore even where
    # .git is missing or hidden by the sandbox.
    process = subprocess.Popen(
        [RIPGREP, "--sort", "path", "--no-require-git", *args],
        # With stdin as a pipe and no path, rg would search stdin instead of the folder.
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    # Drain stderr in the background so rg can't block on a full stderr pipe.
    stderr = bytearray()

    def drain_stderr():
        stderr.extend(process.stderr.read(MAX_WARNING_BYTES))
        while process.stderr.read(65536):
            pass  # Discard the rest so the diagnostic stays bounded.

    drain = threading.Thread(target=drain_stderr)
    drain.start()

    items = []
    truncated = False

    for line in process.stdout:
        item = parse(line)

        if item is None:
            continue

        if len(items) == limit:
            truncated = True
            process.kill()
            break

        items.append(item)

    process.stdout.close()
    process.wait()
    drain.join()
    warning = stderr.decode("utf-8", "replace").rstrip() or None

    # Other errors, such as one unreadable file, still leave useful results.
    if process.returncode == 2 and warning and (
        warning.startswith(("rg: regex parse error:", "rg: error parsing glob"))
    ):
        raise OperationError("invalid_pattern", warning)

    if not truncated and process.returncode not in (0, 1) and not warning:
        warning = f"ripgrep exited with code {process.returncode}"

    return items, truncated, warning


OPERATIONS = {
    "read_file": read_file,
    "write_file": write_file,
    "edit_file": edit_file,
    "view_image": view_image,
    "search_files": search_files,
    "find_files": find_files,
}


def failure(code, message):
    return {"ok": False, "error": {"code": code, "message": message}}


def main():
    request = json.loads(sys.stdin.buffer.read())
    operation = OPERATIONS[request["operation"]]

    try:
        response = {"ok": True, "value": operation(request)}
    except OperationError as error:
        response = failure(error.code, error.message)
    except FileNotFoundError:
        response = failure("not_found", "No such file")
    except NotADirectoryError:
        response = failure("not_a_directory", "A parent of this path is a file")
    except IsADirectoryError:
        response = failure("is_directory", "Path is a directory")
    except PermissionError:
        response = failure("permission_denied", "Access to this path is not allowed")
    except OSError as error:
        # How Linux's sandbox refuses a write: a read-only mount, or a protected file mounted in place.
        if error.errno not in (errno.EROFS, errno.EBUSY):
            raise
        response = failure("permission_denied", "Access to this path is not allowed")
    except UnicodeDecodeError:
        response = failure("not_text", "File is not UTF-8 text")

    json.dump(response, sys.stdout)


main()
