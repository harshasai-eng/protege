"""Runs one file operation inside the workspace sandbox.

Reads one JSON request from stdin and writes one JSON response to stdout.
Expected failures are responses. Anything else crashes with a traceback on
stderr and a non-zero exit, which the caller treats as an internal error.
"""

import base64
import io
import json
import os
import secrets
import stat
import sys

MAX_EDGE = 2048
PNG_MODES = {"RGB", "RGBA", "L", "LA", "P"}


class OperationError(Exception):
    """An expected failure with its response code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def read_file(request):
    """Returns lines offset..offset+limit-1 (1-based) and the file's line count."""
    offset = request["offset"]
    limit = request["limit"]
    lines = []
    total = 0

    # newline="" keeps \r\n intact so a later edit can write the file back unchanged.
    with open(request["path"], encoding="utf-8", newline="") as file:
        for total, line in enumerate(file, start=1):
            if total >= offset and (limit is None or len(lines) < limit):
                lines.append(line)

    return {"content": "".join(lines), "totalLines": total}


def write_file(request):
    """Creates a new UTF-8 file and any missing parent folders. Never overwrites."""
    path = request["path"]
    parent = os.path.dirname(path)

    if parent:
        try:
            os.makedirs(parent, exist_ok=True)
        except FileExistsError:
            # Part of the parent path is a file, not the target already existing.
            raise NotADirectoryError(parent)

    # "x" creates exclusively: it fails if anything, even a symlink, is at the path.
    with open(path, "x", encoding="utf-8", newline="") as file:
        file.write(request["content"])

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
    directory, name = os.path.split(target)
    temp = os.path.join(directory, f".{name}.protege-{secrets.token_hex(4)}")

    try:
        with open(temp, "x", encoding="utf-8", newline="") as file:
            file.write(content)

        os.chmod(temp, stat.S_IMODE(os.stat(target).st_mode))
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


OPERATIONS = {
    "read_file": read_file,
    "write_file": write_file,
    "edit_file": edit_file,
    "view_image": view_image,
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
    except FileExistsError:
        response = failure("already_exists", "A file already exists at this path")
    except NotADirectoryError:
        response = failure("not_a_directory", "A parent of this path is a file")
    except IsADirectoryError:
        response = failure("is_directory", "Path is a directory")
    except PermissionError:
        response = failure("permission_denied", "Access to this path is not allowed")
    except UnicodeDecodeError:
        response = failure("not_text", "File is not UTF-8 text")

    json.dump(response, sys.stdout)


main()
