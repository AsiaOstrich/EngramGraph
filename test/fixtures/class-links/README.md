# Calls on a receiver: the cases the resolution is held to

`cases.json` holds small projects, one per line: the files, and `want`, every CALLS edge that is right
(`caller id->callee id`). They come from the reviews of the class-based resolution; `sup/*` are about `super`, and `exit/*`
were written so that every reason for not linking a call, and every way to match it by name after all, is reached; their
`notLinked` counts the calls without an edge by reason (`NoLinkReason`), and their edges have to be `want` exactly. A `note` says where a case differs from what the
review had. `narrow/*` are calls below an `instanceof` or `isinstance` that names a class of the project (`narrow/lost-*`: the
forms that are not read), and `exit/narrow-*` those where such a guard says nothing about the call, or names a class that is
not the project's.

`golden-0.18.0.json` is what the published egr 0.18.0, which knew no classes, gives for the same files.
`test/class-links-corpus.test.ts` compares the two with the egr of this repository:

- a right edge that 0.18.0 had is still there;
- a wrong edge that is there was already in 0.18.0.

The cases that cannot meet the first, and those that cannot meet the second, are listed in that test with the reason. Both
lists may only get shorter, and so may the number of wrong edges of all cases together.

To add a case: append it to `cases.json`, then write the golden file again from an installed 0.18.0:

    node test/fixtures/class-links/make-golden.mjs <engramgraph 0.18.0>/dist > golden.json

and move it over the old one. Never write the golden file from this repository's own build.
