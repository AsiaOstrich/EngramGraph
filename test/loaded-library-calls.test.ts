// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProjects } from "./helpers/egr-project.js";

/**
 * Python calling a function of the project's own C code through `ctypes`: the variable holds an object of a class from
 * outside the project, and what is called on it can still be the project's.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-loaded-");
});
afterAll(() => egr?.cleanup());

const C = "int cadd(int a) { return a; }\n";
function callersOf(files: Record<string, string>): string[] {
  const r = egr.indexed(files).egr("callers", "cadd", "--json");
  expect(r.status, r.stderr).toBe(0);
  return (JSON.parse(r.stdout) as Array<{ id: string }>).map((c) => c.id).sort();
}

describe("calls on a library loaded with ctypes", () => {
  it("links them however the library is held [ll-held]", () => {
    expect(
      callersOf({
        "m.c": C,
        "top.py": 'import ctypes\n\nlib = ctypes.CDLL("m.so")\n\ndef top():\n    return lib.cadd(1)\n',
        "local.py": 'import ctypes as ct\n\ndef local():\n    lib = ct.WinDLL("m.dll")\n    return lib.cadd(1)\n',
        "field.py": 'import ctypes\n\nclass W:\n    def __init__(self):\n        self.lib = ctypes.PyDLL("m.so")\n    def use(self):\n        return self.lib.cadd(1)\n',
        "named.py": 'from ctypes import CDLL\n\ndef named():\n    lib = CDLL("m.so")\n    return lib.cadd(1)\n',
        "typed.py": "import ctypes\n\ndef typed(lib: ctypes.CDLL):\n    return lib.cadd(1)\n",
        "loader.py": 'import ctypes\n\ndef loader():\n    lib = ctypes.cdll.LoadLibrary("m.so")\n    return lib.cadd(1)\n',
      }),
    ).toEqual(["field.py#W.use", "loader.py#loader", "local.py#local", "named.py#named", "top.py#top", "typed.py#typed"]);
  });

  it("does not link them to a Python function, nor another outside object to a C function [ll-only]", () => {
    expect(callersOf({ "a.py": "def cadd(x):\n    return x\n", "u.py": 'import ctypes\n\ndef use():\n    lib = ctypes.CDLL("m.so")\n    return lib.cadd(1)\n' })).toEqual([]);
    expect(callersOf({ "m.c": C, "u.py": "import socket\n\ndef use():\n    s = socket.Socket()\n    return s.cadd(1)\n" })).toEqual([]);
  });

  it("does not choose between two C functions of the name [ll-two]", () => {
    expect(callersOf({ "m.c": C, "n.c": C, "u.py": 'import ctypes\n\ndef use():\n    lib = ctypes.CDLL("m.so")\n    return lib.cadd(1)\n' })).toEqual([]);
  });
});
