"""Runs one file operation inside the workspace sandbox.

Reads one JSON request from stdin and writes one JSON response to stdout.
Expected failures are responses. Anything else crashes with a traceback on
stderr and a non-zero exit, which the caller treats as an internal error.
"""

import json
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


OPERATIONS = {"read_file": read_file}


def failure(code, message):
    return {"ok": False, "error": {"code": code, "message": message}}


def main():
    request = json.loads(sys.stdin.buffer.read())
    operation = OPERATIONS[request["operation"]]

    try:
        response = {"ok": True, "value": operation(request)}
    except FileNotFoundError:
        response = failure("not_found", "No such file")
    except IsADirectoryError:
        response = failure("is_directory", "Path is a directory")
    except PermissionError:
        response = failure("permission_denied", "Access to this path is not allowed")
    except UnicodeDecodeError:
        response = failure("not_text", "File is not UTF-8 text")

    json.dump(response, sys.stdout)


main()
