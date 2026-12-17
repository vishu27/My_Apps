"""Repo Watchdog's Python helper (standard library only).

  python pyscan.py scan <repo_root>        JSON list of issues: missing docstrings / type hints, TODO comments
  python pyscan.py same < {"before","after"} JSON: is the code identical apart from docstrings and annotations?

`same` is the guardrail for "safe" edits: a docstring/type-hint fix is accepted only if the program's AST,
with docstrings, annotations and typing-only imports removed, is exactly what it was before the edit.
"""
import ast
import io
import json
import os
import re
import sys
import tokenize
from collections import Counter

SKIP_DIRS = {".git", ".hg", ".venv", "venv", "env", "node_modules", "__pycache__", "build", "dist", ".tox", ".mypy_cache", ".watchdog"}
TODO_RE = re.compile(r"#\s*(TODO|FIXME|XXX)\b[:\s]*(.*)", re.IGNORECASE)


def is_test_path(rel):
    parts = rel.replace("\\", "/").split("/")
    name = parts[-1]
    return "tests" in parts[:-1] or "test" in parts[:-1] or name.startswith("test_") or name.endswith("_test.py") or name == "conftest.py"


def missing_hints(fn, in_class):
    args = fn.args
    names = []
    params = args.posonlyargs + args.args + args.kwonlyargs
    for i, a in enumerate(params):
        if in_class and i == 0 and a.arg in ("self", "cls"):
            continue
        if a.annotation is None:
            names.append(a.arg)
    for a in (args.vararg, args.kwarg):
        if a is not None and a.annotation is None:
            names.append(("*" if a is args.vararg else "**") + a.arg)
    returns = fn.returns is None and fn.name != "__init__"
    return names, returns


def scan_file(path, rel):
    with open(path, "rb") as f:
        raw = f.read()
    src = raw.decode("utf-8-sig", errors="replace")  # a UTF-8 BOM is valid Python, not a syntax error
    issues = []
    try:
        tree = ast.parse(src, filename=rel)
    except SyntaxError as e:
        return [{"kind": "syntax_error", "file": rel, "line": e.lineno or 1, "symbol": None, "detail": str(e.msg)}]

    test_file = is_test_path(rel)

    def visit(node, cls=None):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, ast.ClassDef):
                if not test_file and not child.name.startswith("_") and ast.get_docstring(child) is None:
                    issues.append({"kind": "missing_docstring", "file": rel, "line": child.lineno, "end_line": child.end_lineno, "symbol": child.name, "detail": "class has no docstring"})
                visit(child, child.name)
            elif isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                public = not child.name.startswith("_") or child.name == "__init__"
                qual = f"{cls}.{child.name}" if cls else child.name
                if not test_file and public:
                    if child.name != "__init__" and ast.get_docstring(child) is None:
                        issues.append({"kind": "missing_docstring", "file": rel, "line": child.lineno, "end_line": child.end_lineno, "symbol": qual, "detail": "function has no docstring"})
                    args, ret = missing_hints(child, cls is not None)
                    if args or ret:
                        what = ([f"parameters: {', '.join(args)}"] if args else []) + (["return type"] if ret else [])
                        issues.append({"kind": "missing_type_hints", "file": rel, "line": child.lineno, "end_line": child.end_lineno, "symbol": qual, "detail": "missing " + "; ".join(what)})
                # nested functions are implementation details: not scanned

    visit(tree)

    if not test_file:
        try:
            for tok in tokenize.generate_tokens(io.StringIO(src).readline):
                if tok.type == tokenize.COMMENT:
                    m = TODO_RE.match(tok.string)
                    if m:
                        issues.append({"kind": "todo", "file": rel, "line": tok.start[0], "symbol": enclosing(tree, tok.start[0]), "detail": f"{m.group(1).upper()}: {m.group(2).strip()}"})
        except (tokenize.TokenError, IndentationError):
            pass
    return issues


def enclosing(tree, line):
    best = None
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.lineno <= line <= (node.end_lineno or node.lineno):
            if best is None or node.lineno >= best.lineno:
                best = node
    return best.name if best else None


def scan(root):
    issues, files = [], 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for name in sorted(filenames):
            if not name.endswith(".py"):
                continue
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root).replace("\\", "/")
            if os.path.getsize(path) > 500_000:
                continue
            files += 1
            issues.extend(scan_file(path, rel))
    return {"files": files, "issues": issues}


# ---------------------------------------------------------------- AST invariance

TYPING_MODULES = {"typing", "typing_extensions", "collections.abc", "__future__", "types"}


# Nodes allowed inside an annotation that a docs edit adds. Annotations on functions and module/class
# variables are evaluated at runtime, so "def f(x: print('hi'))" would run code: anything beyond plain type
# expressions (names, attributes, subscripts, literals, X | Y) counts as a code change.
SAFE_ANN = (ast.Name, ast.Attribute, ast.Subscript, ast.Constant, ast.Tuple, ast.List, ast.Starred, ast.BinOp, ast.BitOr, ast.expr_context)


def unsafe_annotation(ann):
    for n in ast.walk(ann):
        if not isinstance(n, SAFE_ANN) or (isinstance(n, ast.BinOp) and not isinstance(n.op, ast.BitOr)):
            return True
    return False


def only_imports(body):
    return all(isinstance(s, (ast.Import, ast.ImportFrom, ast.Pass)) or (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant)) for s in body)


class Strip(ast.NodeTransformer):
    """Remove everything a docstring/type-hint edit is allowed to touch, and record what it removed."""

    def __init__(self):
        self.unsafe = []        # ast.dump of annotations that are not plain type expressions
        self.typing_names = set()  # names bound by the typing imports that were removed

    def _ann(self, ann):
        if ann is not None and unsafe_annotation(ann):
            self.unsafe.append(ast.dump(ann))

    def _strip_doc(self, node):
        body = node.body
        if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant) and isinstance(body[0].value.value, str):
            node.body = body[1:] or [ast.Pass()]
        return node

    def visit_Module(self, node):
        self.generic_visit(node)
        return self._strip_doc(node)

    def visit_ClassDef(self, node):
        # Annotated class attributes are fields in dataclasses, NamedTuples, TypedDicts, pydantic models...:
        # adding or removing one changes behaviour, so in a class body an annotation's presence is kept.
        for child in node.body:
            if isinstance(child, ast.AnnAssign):
                child._class_field = True
        self.generic_visit(node)
        return self._strip_doc(node)

    def _fn(self, node):
        self._ann(node.returns)
        self.generic_visit(node)
        node.returns = None
        if hasattr(node, "type_params"):
            node.type_params = []
        return self._strip_doc(node)

    visit_FunctionDef = _fn
    visit_AsyncFunctionDef = _fn

    def visit_arg(self, node):
        self._ann(node.annotation)
        node.annotation = None
        return node

    def visit_AnnAssign(self, node):
        self._ann(node.annotation)
        if getattr(node, "_class_field", False):
            node.annotation = ast.Constant(value="<annotation>")
            if node.value is not None:
                node.value = self.visit(node.value)
            return node
        # "x: int = 1" -> "x = 1"; a bare "x: int" (no value) only annotates, so it disappears
        if node.value is None:
            return None
        return ast.copy_location(ast.Assign(targets=[node.target], value=self.visit(node.value)), node)

    def visit_ImportFrom(self, node):
        if (node.module or "") in TYPING_MODULES:
            self.typing_names.update(a.asname or a.name for a in node.names)
            return None
        return node

    def visit_Import(self, node):
        names = [a for a in node.names if a.name not in TYPING_MODULES]
        self.typing_names.update((a.asname or a.name.split(".")[0]) for a in node.names if a.name in TYPING_MODULES)
        if not names:
            return None
        node.names = names
        return node

    def visit_If(self, node):
        # "if TYPE_CHECKING:" blocks hold typing-only imports; strip them only when that is all they hold
        # (an "else:" branch, or any other statement, runs at runtime and stays part of the code).
        t = node.test
        is_tc = (isinstance(t, ast.Name) and t.id == "TYPE_CHECKING") or (isinstance(t, ast.Attribute) and t.attr == "TYPE_CHECKING")
        if is_tc and not node.orelse and only_imports(node.body):
            return None
        return self.generic_visit(node)


def bound_names(tree):
    """Every identifier the (stripped) code reads or binds."""
    out = set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Name):
            out.add(n.id)
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(n.name)
        elif isinstance(n, ast.arg):
            out.add(n.arg)
        elif isinstance(n, ast.alias):
            out.add(n.asname or n.name.split(".")[0])
    return out


def normalized(src):
    tree = ast.parse(src)
    st = Strip()
    tree = st.visit(tree)
    ast.fix_missing_locations(tree)
    return ast.dump(tree, annotate_fields=True, include_attributes=False), st, tree


def same(payload):
    before_src, after_src = (payload["before"] or "").lstrip("\ufeff"), (payload["after"] or "").lstrip("\ufeff")
    try:
        ast.parse(after_src)
    except SyntaxError as e:
        return {"same": False, "syntax_error": f"line {e.lineno}: {e.msg}"}
    try:
        a, sa, _ = normalized(before_src)
        b, sb, tb = normalized(after_src)
    except SyntaxError as e:
        return {"same": False, "syntax_error": f"original does not parse: {e.msg}"}
    if a != b:
        return {"same": False, "why": "the code (not just docs/annotations) changed"}
    new_unsafe = Counter(sb.unsafe) - Counter(sa.unsafe)
    if new_unsafe:
        return {"same": False, "why": "an annotation contains code that runs (calls, lambdas, operators...): use plain type expressions"}
    shadow = (sb.typing_names - sa.typing_names) & bound_names(tb)
    if shadow:
        return {"same": False, "why": f"a typing import would shadow a name the code uses: {', '.join(sorted(shadow))}"}
    return {"same": True}


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "scan":
        print(json.dumps(scan(sys.argv[2])))
    elif len(sys.argv) == 2 and sys.argv[1] == "same":
        print(json.dumps(same(json.loads(sys.stdin.buffer.read().decode("utf-8")))))
    elif len(sys.argv) == 2 and sys.argv[1] == "syntax":
        src = sys.stdin.buffer.read().decode("utf-8-sig")
        try:
            ast.parse(src)
            print(json.dumps({"ok": True}))
        except SyntaxError as e:
            print(json.dumps({"ok": False, "error": f"line {e.lineno}: {e.msg}"}))
    else:
        print("usage: pyscan.py scan <root> | same | syntax", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
