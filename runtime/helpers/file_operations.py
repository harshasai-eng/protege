"""Runs one file operation inside the workspace sandbox.

Reads one JSON request from stdin and writes one JSON response to stdout.
Expected failures are responses. Anything else crashes with a traceback on
stderr and a non-zero exit, which the caller treats as an internal error.
"""

import json
import os
import sys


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


OPERATIONS = {"read_file": read_file, "write_file": write_file}


def failure(code, message):
    return {"ok": False, "error": {"code": code, "message": message}}


def main():
    request = json.loads(sys.stdin.buffer.read())
    operation = OPERATIONS[request["operation"]]

    try:
        response = {"ok": True, "value": operation(request)}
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
