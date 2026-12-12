# Working on Protege

I'm building Protege both as a product and to learn how to engineer
an agent harness from first principles. I have built agents before.
Help me develop a mental model of the entire program and understand
the code well enough to maintain and extend it myself.

## How we build

- Read ARCHITECTURE.md before making architectural changes.
- Build incrementally, one coherent piece at a time.
- Before implementing, explain where the change fits, what owns the
  state, and how data flows through it.
- Discuss meaningful design decisions and tradeoffs with me.
  Challenge my assumptions when appropriate.
- Prefer simple, explicit, idiomatic TypeScript. Introduce abstractions
  when they solve a concrete problem.
- Keep comments sparse. Let naming and structure explain the code.
- Avoid unrelated changes and premature implementations.

## After each increment

Give me a short walkthrough covering:

1. What we built and how it fits into the larger system.
2. Which files and functions to read, in order, and what to look for.
3. A concrete example tracing execution through the new code.
4. Any important design decisions or TypeScript concepts worth learning.
5. How to verify the behavior and what remains unimplemented.

Keep explanations conversational and concise. Go deeper when I ask.
