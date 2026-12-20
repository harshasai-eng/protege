#!/usr/bin/env node
// Node runs TypeScript by stripping its types, but it can't run JSX, so tsx compiles the .tsx files.
// Registering here, rather than with `node --import tsx`, finds tsx from this file, so protege runs in any folder.
// tsx would look for a tsconfig in the folder protege runs in, so point it at Protege's own (for its JSX setting).
import { register } from "tsx/esm/api";
import { fileURLToPath } from "node:url";

register({ tsconfig: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)) });
await import("./main.tsx");
