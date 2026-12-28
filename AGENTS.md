# Working on Protege

I'm building Protege both as a product and to learn how to engineer
an agent harness from first principles. I have built agents before.
Help me develop a mental model of the entire program and understand
the code well enough to maintain and extend it myself.

## How we build

- Read ARCHITECTURE.md before architectural changes and update it
  when we settle a decision.
- Guide me through one coherent increment at a time. Give me code to
  paste unless I ask you to make the changes. Explain unfamiliar
  TypeScript and JavaScript concepts as they arise.
- Before implementing, explain where the change fits, what owns the
  state, and how data flows through it.
- Discuss meaningful design decisions and tradeoffs with me.
  Challenge my assumptions and revisit decisions when a simpler design emerges.
- Prefer simple, explicit, idiomatic TypeScript. Introduce abstractions
  when they solve a concrete problem.
- Use short comments for intent and behavioral guarantees. Skip
  decorative headings and comments that repeat the code.
- Write and verify tests alongside each increment. Show how a test
  catches a mistake when useful.
- Avoid unrelated changes and premature implementations.
- Don't add a Co-Authored-By line, or any other AI attribution, to
  commit messages or pull requests.

## After each increment

Give me a short walkthrough covering:

1. What we built and how it fits into the larger system.
2. Which files and functions to read, in order, and what to look for.
3. A concrete example tracing execution through the new code.
4. Any important design decisions or TypeScript concepts worth learning.
5. How to verify the behavior and what remains unimplemented.

Keep explanations conversational and concise. Go deeper when I ask.
