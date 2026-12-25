#!/bin/sh
# Installs Protege, or upgrades it when run again:
#   curl -fsSL https://github.com/harshasai-eng/protege/releases/latest/download/install.sh | sh
# Each version gets its own folder, and `current` points at the one in use, so a running session keeps its own.
# Your data in ~/.protege is kept; `protege setup` updates it when a new version needs it.
# PROTEGE_BUNDLE=<file> installs that bundle instead of downloading one, for testing.
set -eu

# All in a function, so a download cut short runs nothing.
main() {
  releases=https://github.com/harshasai-eng/protege/releases/latest/download
  share=$HOME/.local/share/protege
  bin=$HOME/.local/bin

  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) platform=linux-x64 ;;
    Linux-aarch64 | Linux-arm64) platform=linux-arm64 ;;
    Darwin-arm64) platform=darwin-arm64 ;;
    *)
      echo "Protege runs on macOS on Apple Silicon and on Linux (x64 or arm64), not on $(uname -s) $(uname -m)." >&2
      exit 1
      ;;
  esac

  # Inside share, so moving the version into place is a rename. dash skips the EXIT trap on a signal unless it exits.
  mkdir -p "$share"
  tmp=$(mktemp -d "$share/.install.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 130' INT TERM
  archive=$tmp/protege-$platform.tar.gz

  if [ -n "${PROTEGE_BUNDLE:-}" ]; then
    cp "$PROTEGE_BUNDLE" "$archive"
  else
    echo "Downloading Protege for $platform..."
    curl -fSL --progress-bar "$releases/protege-$platform.tar.gz" -o "$archive"
    curl -fsSL "$releases/SHA256SUMS" -o "$tmp/SHA256SUMS"
    expected=$(grep " protege-$platform.tar.gz\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)

    if command -v sha256sum >/dev/null 2>&1; then
      actual=$(sha256sum "$archive" | cut -d' ' -f1)
    else
      actual=$(shasum -a 256 "$archive" | cut -d' ' -f1)
    fi

    if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
      echo "The download doesn't match its checksum, so nothing was installed." >&2
      exit 1
    fi
  fi

  tar -xzf "$archive" -C "$tmp"
  version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$tmp/protege/app/bundle.json")

  if [ -z "$version" ]; then
    echo "The bundle doesn't say which version it is, so nothing was installed." >&2
    exit 1
  fi

  # Setup runs before anything moves, from the unpacked copy, which finds its paths from where it is. So a bundle
  # that can't run leaves the installed one in use. Not being ready yet, such as having no API key, is exit code 3.
  status=0
  setup=$("$tmp/protege/bin/protege" setup </dev/null 2>&1) || status=$?

  case $status in
    0 | 3) ;;
    *)
      echo "$setup" >&2
      echo "Protege $version didn't run, so it wasn't installed." >&2
      exit 1
      ;;
  esac

  # Reinstalling a version replaces its folder; the old one goes with the temporary folder.
  if [ -e "$share/$version" ]; then
    mv "$share/$version" "$tmp/replaced"
  fi

  mv "$tmp/protege" "$share/$version"
  previous=$(readlink "$share/current" 2>/dev/null || true)
  ln -sfn "$version" "$share/current"
  mkdir -p "$bin"
  ln -sfn "$share/current/bin/protege" "$bin/protege"

  # Keep this version and the one before it, which a session that's still running may be using.
  for folder in "$share"/*; do
    case $(basename "$folder") in
      current | "$version" | "$previous") ;;
      *) rm -rf "$folder" ;;
    esac
  done

  echo "Protege $version is installed."
  echo "$setup"

  case ":$PATH:" in
    *":$bin:"*) ;;
    *)
      echo "To run protege, add $bin to your PATH, such as by adding this line to your shell's profile:"
      echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
      ;;
  esac
}

main
