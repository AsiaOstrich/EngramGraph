// SPDX-License-Identifier: MIT
// implements EGR-SPEC-003 (R1, R2)
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GraphConnection } from "../src/graph-db/connection.js";
import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * Two classes of one file with a method of the same name, in the languages where egr reads no types. Every test indexes
 * a project with the built CLI and reads the links out of its graph.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-samename-");
});
afterAll(() => egr?.cleanup());

async function links(p: EgrProject): Promise<string[]> {
  const conn = GraphConnection.open(p.db, { readOnly: true });
  try {
    return (await conn.query("MATCH (a:Function)-[r:CALLS]->(b:Function) RETURN a.id AS a, b.id AS b")).map((r) => `${String(r.a)} -> ${String(r.b)}`).sort();
  } finally {
    await conn.close();
  }
}

describe("a call of a name that several methods of the file have", () => {
  it("goes to the method of the caller's own class [sn-own]", async () => {
    const p = egr.indexed({
      "a.cs": "class A { void Save() {} void Run() { Save(); } void Too() { this.Save(); } }\nclass B { void Save() {} void Go() { Save(); } }\n",
      "A.java": "class A { void save() {} void run() { save(); } void too() { this.save(); } void ref() { f(this::save); } }\nclass B { void save() {} void go() { save(); } }\n",
      "a.php": "<?php\nclass A { function save() {} function run() { $this->save(); } function too() { self::save(); static::save(); } }\nclass B { function save() {} function go() { $this->save(); } }\n",
      "a.rb": "class A\n  def save; end\n  def run; save(); end\n  def too; self.save; end\nend\nclass B\n  def save; end\n  def go; save(); end\nend\n",
    });
    expect(await links(p)).toEqual([
      "A.java#A.ref -> A.java#A.save",
      "A.java#A.run -> A.java#A.save",
      "A.java#A.too -> A.java#A.save",
      "A.java#B.go -> A.java#B.save",
      "a.cs#A.Run -> a.cs#A.Save",
      "a.cs#A.Too -> a.cs#A.Save",
      "a.cs#B.Go -> a.cs#B.Save",
      "a.php#A.run -> a.php#A.save",
      "a.php#A.too -> a.php#A.save",
      "a.php#B.go -> a.php#B.save",
      "a.rb#A.run -> a.rb#A.save",
      "a.rb#A.too -> a.rb#A.save",
      "a.rb#B.go -> a.rb#B.save",
    ]);
  });

  it("goes to the class it extends in this file, for the parent and for what the class has not itself [sn-parent]", async () => {
    const p = egr.indexed({
      "a.cs": "class A { public void Save() {} }\nclass B : A { void Go() { Save(); } void Up() { base.Save(); } }\nclass C : A { public void Save() {} void Up() { base.Save(); } }\n",
      "A.java": "class A<T> { void save() {} }\nclass B extends A<String> { void go() { save(); } }\nclass C extends A<String> { void save() {} void up() { super.save(); } }\n",
      "a.php": "<?php\nclass A { function save() {} }\nclass B extends A { function go() { $this->save(); } }\nclass C extends A { function save() {} function up() { parent::save(); } }\n",
      "a.rb": "class A\n  def save; end\nend\nclass B < A\n  def go; save(); end\nend\nclass C\n  def save; end\nend\n",
    });
    expect(await links(p)).toEqual([
      "A.java#B.go -> A.java#A.save",
      "A.java#C.up -> A.java#A.save",
      "a.cs#B.Go -> a.cs#A.Save",
      "a.cs#B.Up -> a.cs#A.Save",
      "a.cs#C.Up -> a.cs#A.Save",
      "a.php#B.go -> a.php#A.save",
      "a.php#C.up -> a.php#A.save",
      "a.rb#B.go -> a.rb#A.save",
    ]);
  });

  it("goes to the class written before the name, and to an outer class without one in C# and Java [sn-class]", async () => {
    const p = egr.indexed({
      "a.cs": "class A { public static void Save() {} class In { void Go() { Save(); } } }\nclass B { public static void Save() {} void Go() { A.Save(); } }\n",
      "A.java": "class A { static void save() {} class In { void go() { save(); } } }\nclass B { static void save() {} void go() { A.save(); } }\n",
      "a.php": "<?php\nclass A { static function save() {} }\nclass B { static function save() {} function go() { A::save(); } }\n",
      "a.rb": "class A\n  def self.save; end\nend\nclass B\n  def self.save; end\n  def go; A.save; end\nend\n",
    });
    expect(await links(p)).toEqual([
      "A.java#A.In.go -> A.java#A.save",
      "A.java#B.go -> A.java#A.save",
      "a.cs#A.In.Go -> a.cs#A.Save",
      "a.cs#B.Go -> a.cs#A.Save",
      "a.php#B.go -> a.php#A.save",
      "a.rb#B.go -> a.rb#A.save",
    ]);
  });

  it("has no link where the file does not say, and callers counts it [sn-open]", async () => {
    const p = egr.indexed({
      "a.cs": "class A { public void Save() {} }\nclass B { public void Save() {} void Go(A a) { a.Save(); } }\nclass C : Elsewhere { void Go() { Save(); } }\n",
      "A.java": "class A { void save() {} }\nclass B { void save() {} Object o = new Z() { public String toString() { return this.save(); } }; }\n",
      "a.php": "<?php\nclass A { function save() {} }\nclass B { function save() {} function go($a) { $a->save(); save(); } }\n",
    });
    expect(await links(p)).toEqual([]);
    expect(p.egr("callers", "Save").stdout).toContain('2 more call site(s) of the name "Save" were not linked');
  });

  it("goes to the function in no class where nothing stands before the name [sn-free]", async () => {
    const p = egr.indexed({
      "a.php": "<?php\nfunction save() {}\nclass A { function save() {} function go() { save(); } function own() { $this->save(); } }\n",
      "a.rb": "def save; end\nclass A\n  def save; end\n  def go; save(); end\nend\nclass B\n  def go; save(); end\nend\n",
    });
    expect(await links(p)).toEqual(["a.php#A.go -> a.php#save", "a.php#A.own -> a.php#A.save", "a.rb#A.go -> a.rb#A.save", "a.rb#B.go -> a.rb#save"]);
  });

  it("is not guessed from another file either [sn-other-file]", async () => {
    const two = egr.indexed({ "a.cs": "class A { public void Save() {} }\nclass B { public void Save() {} }\n", "c.cs": "class C { void Go(A a) { a.Save(); } }\n" });
    expect(await links(two)).toEqual([]);
  });

  it("does not take a variable for a keyword of another language, or for a class [sn-words]", async () => {
    const p = egr.indexed({
      "A.java": "class Base { void add() {} }\nclass Node extends Base { Node parent; Node self; void add() {} void up() { parent.add(); } void me() { self.add(); } }\n",
      "a.rb": "class Base\n  def add; end\nend\nclass Node < Base\n  def add; end\n  def up(parent); parent.add(1); end\n  def on(base); base.add(1); end\n  def to; super.add(1); end\nend\n",
      "a.cs": "class Tree { void Add() {} }\nclass Node : Tree { Node parent; void Add() {} void Up() { parent.Add(); } void On(Tree super) { super.Add(); } void Me(Node self) { self.Add(); } }\n",
      "r.cs": "class Repo { public static void Put() {} }\nclass Other { public void Put() {} }\nclass S { Other Repo; void F() { Repo.Put(); } }\n",
    });
    expect(await links(p)).toEqual([]);
  });

  it("stops where a parent of another file, a trait, a module or an object made on the spot can have the method [sn-stop]", async () => {
    const p = egr.indexed({
      "a.cs": "class Base { public void Save() {} }\nclass A : Other.Lib.Base { void Run() { Save(); } void Up() { base.Save(); } }\nclass Outer { public void Save() {} class In : External { void Run() { Save(); } } }\n",
      "A.java": "class Base { void save() {} }\nclass A extends com.lib.Base { void run() { save(); } }\nclass Outer { void save() {} class In extends External { void run() { save(); } }\n void on() { new Base() { void go() { save(); } }; } }\nclass D extends Base { void save() {} class In { void run() { D.super.save(); } } }\n",
      "a.php": "<?php\nclass Model { function save() {} }\ntrait T { function save() {} }\nclass A extends \\Vendor\\Model { function run() { $this->save(); } }\nclass B extends Model { use T; function run() { $this->save(); } }\n",
      "a.rb": "class Base\n  def save; end\nend\nmodule M\n  def save; end\nend\ndef save; end\nclass A < Remote::Base\n  def run; save(1); end\nend\nclass B < Base\n  include M\n  def run; save(1); end\nend\nclass C\n  prepend M\n  def save; end\n  def run; save(1); end\nend\n",
    });
    expect(await links(p)).toEqual([]);
  });

  it("goes to the default method of an interface of the file, after the parent class [sn-default]", async () => {
    const p = egr.indexed({
      "A.java": "interface I { default void save() {} }\nclass Outer { void save() {} class In implements I { void run() { save(); } } class Job implements Runnable { public void run() { save(); } } }\nclass P { void save() {} }\nclass Q extends P implements I { void go() { this.save(); } }\n",
      "a.cs": "interface IStore { void Save(); }\nclass Outer { void Save() {} class In : IStore { void Run() { Save(); } } }\nclass Z { void Save() {} }\n",
    });
    expect(await links(p)).toEqual(["A.java#Outer.In.run -> A.java#I.save", "A.java#Outer.Job.run -> A.java#Outer.save", "A.java#Q.go -> A.java#P.save", "a.cs#Outer.In.Run -> a.cs#Outer.Save"]);
  });

  it("goes to the function in no class from another file, where nothing stands before the name [sn-free-other-file]", async () => {
    const p = egr.indexed({
      "a.php": "<?php\nclass A { function fmt() {} }\nfunction fmt() {}\n",
      "b.php": "<?php\nfunction go() { fmt(); }\nfunction on($a) { $a->fmt(); }\n",
      "a.rb": "class A\n  def self.pad(x); end\nend\ndef pad(x); end\n",
      "b.rb": "def go; pad(1); end\ndef on(a); a.pad(1); end\n",
    });
    expect(await links(p)).toEqual(["b.php#go -> a.php#fmt", "b.rb#go -> a.rb#pad"]);
  });

  it("changes nothing where one function of the name has a body [sn-one]", async () => {
    const p = egr.indexed({
      "a.cs": "interface I { void Save(); }\nclass A : I { public void Save() {} }\nclass B { void Go(I i) { i.Save(); } }\n",
      "c.cs": "class C { void Go(I i) { i.Save(); } }\n",
    });
    expect(await links(p)).toEqual(["a.cs#B.Go -> a.cs#A.Save", "c.cs#C.Go -> a.cs#A.Save"]);
  });

  it("gives the same links incrementally as in full [sn-incremental]", async () => {
    const one = "class A { public void Save() {} void Run() { Save(); } }\n";
    const c = "class C { void Go(A a) { a.Save(); } }\n";
    const p = egr.indexed({ "a.cs": one, "c.cs": c });
    p.index("--incremental");
    expect(await links(p)).toEqual(["a.cs#A.Run -> a.cs#A.Save", "c.cs#C.Go -> a.cs#A.Save"]);
    p.put("a.cs", `${one}class B { public void Save() {} }\n`);
    p.index("--incremental");
    expect(await links(p)).toEqual(["a.cs#A.Run -> a.cs#A.Save"]);
    p.put("a.cs", one);
    p.index("--incremental");
    expect(await links(p)).toEqual(["a.cs#A.Run -> a.cs#A.Save", "c.cs#C.Go -> a.cs#A.Save"]);
  });
});
