# Protege

An agent harness that learns a business user's recurring work.

## Install

On macOS (Apple Silicon) or Linux (x64 or arm64, including WSL on Windows):

```
curl -fsSL https://github.com/harshasai-eng/protege/releases/latest/download/install.sh | sh
```

It installs Protege, with its own Node and Python, to `~/.local/share/protege` and links `protege` into
`~/.local/bin`. Then it runs `protege setup`, which says what's left: usually your API key, in `~/.protege/.env`.
On Linux the sandbox also needs bubblewrap and socat, and setup gives the command for them.

Run the same command again to upgrade. Your data in `~/.protege` is kept, and setup updates its database when a
new version needs it. To uninstall, delete `~/.local/share/protege` and `~/.local/bin/protege`.

Run `protege` in the folder you want it to work in.

## Develop

```
npm ci
npm run build:runtime   # needs uv
npm run installer
npm link
```

See ARCHITECTURE.md for how it's built.
