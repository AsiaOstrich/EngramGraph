# SPDX-License-Identifier: MIT
"""What Python itself says the receiver of each method call is. Used by check-class-links.mjs; reads nothing of egr.

Input (stdin, JSON): {"root": <dir>, "files": [<path relative to root>, ...]}
Output (stdout, JSON): {"sites": [[file, caller, method, line, verdict, [[file, line], ...]], ...], "unparsed": [file, ...]}

  caller   the definitions around the call, joined with dots (`Outer.method.inner`), as in egr's ids
  verdict  "told"    the class is known: the list holds the `def` lines the call can reach, empty when the first class
                     that could answer is not in the files; for `self` and `super()` in a class without the method, what
                     its subclasses have
           "several" the same, and the subclasses have different ones: which it is depends on the object
           "hidden"  the name is no class here, though a class or an import of that name exists further out
           "unknown" this script cannot tell

Which scope a name belongs to is asked of the standard library's `symtable` (the compiler's own tables), the order of a
class's parents of real classes built with `type()`, and whether a name of the standard library is a class of the
library itself, so none of them repeats what egr does.
"""

import ast
import builtins
import importlib
import inspect
import json
import os
import symtable
import sys

NO_METHODS = {"object", "ABC", "Generic", "Protocol"}
NOT_IMPORTED = {"antigravity", "this", "idlelib", "turtledemo", "turtle", "lib2to3", "test"}  # they do something, or are the files asked about
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
NO_DEF = ("", 0)


def standard_class(module, name):
    """The class `name` of a module of the standard library (of the language itself without one), else None."""
    if module is None:
        found = getattr(builtins, name, None)
        return found if inspect.isclass(found) else None
    top = module.split(".")[0]
    if top not in sys.stdlib_module_names or top in NOT_IMPORTED:
        return None
    try:
        found = getattr(importlib.import_module(module), name)
    except Exception:
        return None
    return found if inspect.isclass(found) else None


class Scope:
    def __init__(self, node, table, parent, module):
        self.node, self.parent, self.module = node, parent, module
        self.inlined = table is None  # a comprehension the compiler puts into the code around it, or a lambda in an annotation, has no table of its own
        self.table = table or parent.table
        self.bindings = {}  # name -> [node that binds it]
        self.fields = {}  # for a class: name -> [(value or annotation, scope)]


class Module:
    def __init__(self, path, tree, table):
        self.path, self.tree, self.calls, self.scopes = path, tree, [], {}
        self.top = Scope(tree, table, None, self)
        self.names = {}


def children_of(table):
    """The tables below one, looking through the ones Python makes for type parameters."""
    out = []
    for child in table.get_children():
        if "type" in str(child.get_type()).lower() and child.get_type() != "function" and child.get_type() != "class":
            out.extend(children_of(child))
        else:
            out.append(child)
    return out


def table_name(node):
    return {ast.Lambda: "lambda", ast.ListComp: "listcomp", ast.SetComp: "setcomp", ast.DictComp: "dictcomp", ast.GeneratorExp: "genexpr"}.get(type(node)) or node.name


class Reader(ast.NodeVisitor):
    def __init__(self, module):
        self.module, self.scope, self.path, self.functions = module, module.top, [], []
        self.taken = set()

    def bind(self, name, node, scope=None):
        scope = scope or self.scope
        try:
            symbol = None if scope.inlined else scope.table.lookup(name)
        except KeyError:
            symbol = None
        if symbol is not None and symbol.is_declared_global():
            scope = self.module.top
        elif symbol is not None and symbol.is_nonlocal():
            scope = binding_scope(scope, name) or scope
        scope.bindings.setdefault(name, []).append(node)

    def enter(self, node, visit):
        for table in children_of(self.scope.table):
            if table.get_name().strip("<>") == table_name(node) and table.get_lineno() == node.lineno and table.get_id() not in self.taken:
                self.taken.add(table.get_id())
                break
        else:
            table = None
        if table is None and not isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.Lambda)):
            raise LookupError(f"no symbol table for {type(node).__name__} at line {node.lineno}")
        outer, self.scope = self.scope, Scope(node, table, self.scope, self.module)
        self.module.scopes[node] = self.scope
        visit()
        self.scope = outer

    def named(self, name, node, visit):
        self.path.append(name)
        if not isinstance(node, ast.ClassDef):
            self.functions.append(".".join(self.path))
        visit()
        if not isinstance(node, ast.ClassDef):
            self.functions.pop()
        self.path.pop()

    def visit_ClassDef(self, node):
        self.bind(node.name, node)
        for part in [*node.decorator_list, *node.bases, *node.keywords]:
            self.visit(part)
        self.named(node.name, node, lambda: self.enter(node, lambda: [self.visit(s) for s in node.body]))

    def visit_FunctionDef(self, node):
        self.bind(node.name, node)
        for part in [*node.decorator_list, *node.args.defaults, *[d for d in node.args.kw_defaults if d]]:
            self.visit(part)
        self.named(node.name, node, lambda: self.enter(node, lambda: (self.arguments(node), [self.visit(s) for s in node.body])))

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Lambda(self, node):
        self.enter(node, lambda: (self.arguments(node), self.visit(node.body)))

    def arguments(self, node):
        a = node.args
        for arg in [*a.posonlyargs, *a.args, *a.kwonlyargs, *filter(None, [a.vararg, a.kwarg])]:
            self.bind(arg.arg, arg)

    def comprehension(self, node):
        self.visit(node.generators[0].iter)

        def inner():
            for i, g in enumerate(node.generators):
                self.targets(g.target)
                if i:
                    self.visit(g.iter)
                for test in g.ifs:
                    self.visit(test)
            for part in ("key", "value", "elt"):
                if getattr(node, part, None):
                    self.visit(getattr(node, part))

        self.enter(node, inner)

    visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = comprehension

    def targets(self, target, value=None):
        if isinstance(target, ast.Name):
            self.bind(target.id, value if value is not None else target)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for e in target.elts:
                self.targets(e)
        elif isinstance(target, ast.Starred):
            self.targets(target.value)
        else:
            if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self":
                owner = own_class(self.scope, "self")
                if owner:
                    self.module.scopes[owner].fields.setdefault(target.attr, []).append((value if value is not None else target, self.scope))
            self.visit(target)

    def visit_Assign(self, node):
        if len(node.targets) == 1 and isinstance(node.targets[0], ast.Name) and isinstance(node.value, ast.Lambda):
            self.targets(node.targets[0], node)
            self.named(node.targets[0].id, node.value, lambda: self.visit(node.value))
            return
        self.visit(node.value)
        for t in node.targets:
            self.targets(t, node if not isinstance(t, (ast.Tuple, ast.List)) else None)

    def visit_AnnAssign(self, node):
        if node.value:
            self.visit(node.value)
        self.targets(node.target, node)
        if isinstance(self.scope.node, ast.ClassDef) and isinstance(node.target, ast.Name):
            self.scope.fields.setdefault(node.target.id, []).append((node, self.scope))

    def visit_NamedExpr(self, node):
        self.visit(node.value)
        scope = self.scope
        while isinstance(scope.node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            scope = scope.parent
        self.bind(node.target.id, node.target, scope)

    def visit_AugAssign(self, node):
        self.visit(node.value)
        self.targets(node.target)

    def visit_For(self, node):
        self.targets(node.target)
        for part in [node.iter, *node.body, *node.orelse]:
            self.visit(part)

    visit_AsyncFor = visit_For

    def visit_withitem(self, node):
        self.visit(node.context_expr)
        if node.optional_vars:
            self.targets(node.optional_vars)

    def visit_ExceptHandler(self, node):
        if node.name:
            self.bind(node.name, node)
        self.generic_visit(node)

    def visit_MatchAs(self, node):
        if node.name:
            self.bind(node.name, node)
        self.generic_visit(node)

    def visit_MatchStar(self, node):
        if node.name:
            self.bind(node.name, node)

    def visit_Import(self, node):
        for alias in node.names:
            self.bind(alias.asname or alias.name.split(".")[0], (node, alias))

    def visit_ImportFrom(self, node):
        for alias in node.names:
            if alias.name != "*":
                self.bind(alias.asname or alias.name, (node, alias))
            else:
                self.module.star = True

    def visit_Call(self, node):
        if isinstance(node.func, (ast.Attribute, ast.Name)) and self.functions:
            self.module.calls.append((self.functions[-1], node, self.scope))
        self.generic_visit(node)


def binding_scope(scope, name):
    """The scope whose name this is, by the compiler's tables; None for a global name."""
    s, first = scope, True
    while s:
        if s.inlined:
            if name in s.bindings:
                return s
            s = s.parent
            continue
        try:
            symbol = s.table.lookup(name)
        except KeyError:
            symbol = None
        if symbol is not None:
            if s.parent is None:
                return s
            if symbol.is_local() and not symbol.is_declared_global() and (first or not isinstance(s.node, ast.ClassDef)):
                return s
            if symbol.is_global():
                while s.parent:
                    s = s.parent
                return s
        s, first = s.parent, False
    return scope.module.top


def own_class(scope, name):
    """The class whose method has `name` as its first parameter, as seen from a scope."""
    s = binding_scope(scope, name)
    if s is None or not isinstance(s.node, (*FUNCTIONS, ast.Lambda)) or not isinstance(s.parent.node, ast.ClassDef):
        return None
    args = [*s.node.args.posonlyargs, *s.node.args.args]
    return s.parent.node if args and args[0].arg == name and len(s.bindings.get(name, [])) == 1 else None


class Project:
    def __init__(self, root, files):
        self.modules, self.unparsed, self.built, self.all = {}, [], {}, None
        # the package the root is, by the names Python gives it: `pkg/inner/`, or "" when it is not one
        self.package, above = "", os.path.abspath(root)
        while os.path.isfile(os.path.join(above, "__init__.py")):
            above, name = os.path.split(above)
            self.package = f"{name}/{self.package}"
        for path in files:
            try:
                source = open(os.path.join(root, path), "rb").read()
                module = Module(path, ast.parse(source), symtable.symtable(source, path, "exec"))
                reader = Reader(module)
                for statement in module.tree.body:
                    reader.visit(statement)
                self.modules[path] = module
            except (SyntaxError, ValueError, LookupError, UnicodeDecodeError, RecursionError) as e:
                self.unparsed.append(f"{path}: {e or type(e).__name__}")

    def file_of(self, module, node, name):
        """The module an import statement reads, as a file of the project."""
        if isinstance(node, ast.ImportFrom) and node.level:
            base = os.path.dirname(module.path)
            for _ in range(node.level - 1):
                base = os.path.dirname(base)
            stem = os.path.normpath(os.path.join(base, (name or "").replace(".", "/")))
        else:
            stem = (name or "").replace(".", "/")
            if self.package and f"{stem}/".startswith(self.package):
                stem = stem[len(self.package):]
                inside = f"{stem}.py" if f"{stem}.py" in self.modules else f"{stem}/__init__.py".lstrip("/")
                return self.modules.get(inside)
        near = os.path.join(os.path.dirname(module.path), stem)
        for candidate in (f"{stem}.py", f"{stem}/__init__.py", f"{near}.py", f"{near}/__init__.py"):
            if os.path.normpath(candidate) in self.modules:
                return self.modules[os.path.normpath(candidate)]
        return None

    # A name used as a class: ("class", [(module, node)]), ("outside", name, module), ("hidden",), ("unknown",)
    def class_of(self, scope, expr, depth=0):
        if isinstance(expr, ast.Constant) and isinstance(expr.value, str) and expr.value.isidentifier():
            return self.class_named(scope, expr.value, depth)
        if isinstance(expr, ast.Name):
            return self.class_named(scope, expr.id, depth)
        if isinstance(expr, ast.Subscript):
            head = self.class_of(scope, expr.value, depth)
            inside = expr.slice.elts if isinstance(expr.slice, ast.Tuple) else [expr.slice]
            if head in (("outside", "Union", "typing"), ("outside", "Union", "typing_extensions")):
                return self.either(scope, inside, depth)
            of_typing = head[0] == "outside" and head[2] in ("typing", "typing_extensions") and head[1] in ("Optional", "Type", "Annotated", "ClassVar", "Final")
            return self.class_of(scope, inside[0], depth) if of_typing or head == ("outside", "type", None) else head
        if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.BitOr):
            return self.either(scope, [expr.left, expr.right], depth)
        if isinstance(expr, ast.Attribute):
            dotted = ast.unparse(expr.value)
            head = dotted.split(".")[0]
            where = binding_scope(scope, head) if head.isidentifier() else None
            found = where.bindings.get(head, []) if where else []
            imports = [f for f in found if isinstance(f, tuple) and isinstance(f[0], ast.Import) and not f[1].asname]
            if len(imports) == len(found) and "." in dotted and any(f[1].name == dotted for f in imports):  # `import a.b` + `a.b.C`
                target = self.file_of(scope.module, imports[0][0], dotted)
                return self.exported(target, expr.attr, depth) if target else ("outside", expr.attr, dotted)
            if isinstance(expr.value, ast.Name) and len(found) == 1 and isinstance(found[0], tuple):
                node, alias = found[0]
                name = f"{node.module or ''}.{alias.name}".strip(".") if isinstance(node, ast.ImportFrom) else alias.name
                target = self.file_of(scope.module, node, name)
                return self.exported(target, expr.attr, depth) if target else ("outside", expr.attr, name)
        return ("unknown",)

    def either(self, scope, types, depth):
        """The class of an object that has one of these types, when all but one are None or a type of the language."""
        some = [self.class_of(scope, t, depth) for t in types if not (isinstance(t, ast.Constant) and t.value is None)]
        classes = [t for t in some if not (t[0] == "outside" and t[2] is None)]
        return ("unknown",) if len(classes) > 1 else (classes or some or [("unknown",)])[0]

    def class_named(self, scope, name, depth=0):
        where = binding_scope(scope, name)
        found = where.bindings.get(name, [])
        found = [f for f in found if not (isinstance(f, ast.Assign) and isinstance(f.value, ast.Constant) and f.value.value is None)] or found
        if not found:
            return ("unknown",) if getattr(scope.module, "star", False) else ("outside", name, None)
        if all(isinstance(f, ast.ClassDef) for f in found):
            return ("class", [(scope.module, f) for f in found])
        if len(found) == 1 and isinstance(found[0], tuple):
            node, alias = found[0]
            if isinstance(node, ast.Import):
                return ("unknown",)
            target = self.file_of(scope.module, node, node.module)
            return self.exported(target, alias.name, depth) if target else ("outside", alias.name, "." * node.level + (node.module or ""))
        outer = where.parent
        while outer:
            if any(isinstance(b, (ast.ClassDef, tuple)) for b in outer.bindings.get(name, [])):
                return ("hidden",)
            outer = outer.parent
        return ("unknown",)

    def exported(self, module, name, depth):
        return self.class_named(module.top, name, depth + 1) if depth < 6 and module.top.bindings.get(name) else ("unknown",)

    def instance(self, scope, expr, depth=0):
        """The class of the object an expression gives."""
        if depth > 5:
            return ("unknown",)
        if isinstance(expr, ast.Call):
            if isinstance(expr.func, ast.Name) and expr.func.id in ("super", "cls", "type"):
                return ("unknown",)
            made = self.class_of(scope, expr.func)
            return ("unknown",) if made[0] == "outside" and standard_class(made[2], made[1]) is None else made  # a function can give anything
        if isinstance(expr, ast.Name):
            owner = own_class(scope, expr.id) if expr.id in ("self", "cls") else None
            if owner:
                return ("class", [(scope.module, owner)])
            where = binding_scope(scope, expr.id)
            found = where.bindings.get(expr.id, [])
            if not found or any(isinstance(f, (ast.ClassDef, tuple)) for f in found):
                return self.class_named(scope, expr.id)
            return self.written(found, where, depth)
        if isinstance(expr, ast.Attribute) and isinstance(expr.value, ast.Name) and expr.value.id == "self":
            owner = own_class(scope, "self")
            writes = scope.module.scopes[owner].fields.get(expr.attr, []) if owner else []
            if writes:
                results = [self.written([w], s, depth) for w, s in writes]
                annotated = [r for (w, _), r in zip(writes, results) if isinstance(w, ast.AnnAssign)]
                if annotated and len(writes) > 1:
                    return ("unknown",)
                return results[0] if all(r == results[0] for r in results) else ("unknown",)
        return ("unknown",)

    def written(self, found, scope, depth):
        found = [f for f in found if not (isinstance(f, ast.Assign) and isinstance(f.value, ast.Constant) and f.value.value is None)]
        results = []
        for f in found:
            if isinstance(f, ast.Assign):
                results.append(self.instance(scope, f.value, depth + 1))
            elif isinstance(f, ast.AnnAssign) and len(found) == 1:
                value = f.value if isinstance(f.value, ast.Call) else None
                built = self.instance(scope, value, depth + 1) if value else ("unknown",)
                results.append(built if built[0] == "class" else self.class_of(scope, f.annotation))
            elif isinstance(f, ast.arg) and f.annotation and len(found) == 1 and scope.parent:
                results.append(self.class_of(scope.parent, f.annotation))
            else:
                return ("unknown",)
        if results and all(r == results[0] for r in results):
            return results[0]
        return ("unknown",)

    def real(self, module, node, busy=()):
        """A real class with the parents this one has; what is outside the files is a class of its own name."""
        if node in self.built:
            return self.built[node]
        if node in busy:
            raise TypeError("loop")
        bases = []
        scope = module.scopes[node].parent
        for i, base in enumerate(node.bases):
            head = base.value if isinstance(base, ast.Subscript) else base
            last = head.attr if isinstance(head, ast.Attribute) else getattr(head, "id", None)
            found = self.class_of(scope, head)
            if found[0] == "class" and len(found[1]) == 1 and found[1][0][1] is not node:
                bases.append(self.real(*found[1][0], (*busy, node)))
            elif last in NO_METHODS and found[0] != "class":
                continue
            else:
                key = ("outside", last) if found[0] == "outside" else ("untold", id(node), i)
                bases.append(self.built.setdefault(key, type(str(last), (), {"_outside": standard_class(found[2], found[1])} if found[0] == "outside" else {"_untold": True})))
        cls = type(node.name, tuple(bases), {"_node": (module, node)})
        self.built[node] = cls
        return cls

    def alias(self, scope, found, depth):
        """`name = method` or `name = Other.method` in a class body."""
        value = found[0].value if len(found) == 1 and isinstance(found[0], ast.Assign) else None
        if isinstance(value, ast.Name):
            return [(scope.module.path, f.lineno) for f in scope.bindings.get(value.id, []) if isinstance(f, FUNCTIONS)]
        if isinstance(value, ast.Attribute) and depth < 4:
            owner = self.class_of(scope, value.value)
            return (self.reached(owner[1], value.attr, depth=depth + 1) or []) if owner[0] == "class" else []
        return []

    def first(self, order, method, depth):
        """The `def` lines of the first class of an order that has `method`; None when that cannot be told.

        NO_DEF stands for a class that has the name for something else than a `def` of these files.
        """
        for cls in order:
            if "_untold" in cls.__dict__:
                return None
            if cls is object:
                break
            if "_outside" in cls.__dict__:
                if cls.__dict__["_outside"] and not hasattr(cls.__dict__["_outside"], method):
                    continue
                break
            m, n = cls.__dict__["_node"]
            hits = [f for f in m.scopes[n].bindings.get(method, []) if isinstance(f, FUNCTIONS) or (isinstance(f, ast.Assign) and isinstance(f.value, ast.Lambda))]
            if hits:
                return [(m.path, h.value.lineno if isinstance(h, ast.Assign) else h.lineno) for h in hits]
            if method in m.scopes[n].bindings:
                return self.alias(m.scopes[n], m.scopes[n].bindings[method], depth) or [NO_DEF]
        return []

    def reached(self, classes, method, above=False, depth=0):
        """The `def` lines a call of `method` on an object of the class can reach; None when that cannot be told."""
        lines = set()
        for module, node in classes:
            order = self.real(module, node).__mro__
            found = self.first(order[1:] if above else order, method, depth)
            if found is None:
                return None
            lines.update(found)
        return sorted(lines)

    def through_subclasses(self, module, node, method, above):
        """The same for `self` (`super()`: `above`) in a class that has no such method: what an object of a subclass has."""
        if self.all is None:
            self.all = []
            for m in self.modules.values():
                for n in m.scopes:
                    if isinstance(n, ast.ClassDef):
                        try:
                            self.all.append(self.real(m, n))
                        except (TypeError, RecursionError):
                            pass  # it has no order
        cls = self.real(module, node)
        lines = set()
        for sub in self.all:
            order = sub.__mro__
            if cls in order[1:]:
                lines.update(self.first(order[order.index(cls) + 1 :] if above else order, method, 0) or [])
        return sorted(lines)

    def sites(self):
        for module in self.modules.values():
            for caller, call, scope in module.calls:
                if isinstance(call.func, ast.Name):  # `send()` is not sent to an object, but can be why an edge is there
                    yield [module.path, caller, call.func.id, call.lineno, "unknown", []]
                    continue
                target, method = call.func.value, call.func.attr
                above = isinstance(target, ast.Call) and isinstance(target.func, ast.Name) and target.func.id == "super"
                if above:
                    s = scope
                    while s and not isinstance(s.node, ast.ClassDef):
                        s = s.parent
                    found = ("class", [(module, s.node)]) if s and not target.args else ("unknown",)
                else:
                    found = self.instance(scope, target)
                lines, verdict = [], {"class": "told", "outside": "told", "hidden": "hidden"}.get(found[0], "unknown")
                if found[0] == "class":
                    try:
                        lines = self.reached(found[1], method, above)
                        if lines is None:
                            lines, verdict = [], "unknown"
                        elif set(lines) <= {NO_DEF} and (above or (isinstance(target, ast.Name) and target.id in ("self", "cls") and own_class(scope, target.id))):
                            lines = sorted({*lines, *self.through_subclasses(*found[1][0], method, above)})
                            verdict = "several" if len(lines) > 1 else verdict
                    except (TypeError, RecursionError):
                        verdict = "unknown"
                yield [module.path, caller, method, call.lineno, verdict, [at for at in lines if at != NO_DEF]]


def main():
    asked = json.load(sys.stdin)
    project = Project(asked["root"], asked["files"])
    json.dump({"sites": list(project.sites()), "unparsed": project.unparsed}, sys.stdout)


if __name__ == "__main__":
    sys.setrecursionlimit(5000)
    main()
