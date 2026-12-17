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
    src = raw.decode("utf-8", errors="replace")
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


class Strip(ast.NodeTransformer):
    """Remove everything a docstring/type-hint edit is allowed to touch."""

    def _strip_doc(self, node):
        body = node.body
        if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant) and isinstance(body[0].value.value, str):
            node.body = body[1:] or [ast.Pass()]
        return node

    def visit_Module(self, node):
        self.generic_visit(node)
        return self._strip_doc(node)

    def visit_ClassDef(self, node):
        self.generic_visit(node)
        return self._strip_doc(node)

    def _fn(self, node):
        self.generic_visit(node)
        node.returns = None
        if hasattr(node, "type_params"):
            node.type_params = []
        return self._strip_doc(node)

    visit_FunctionDef = _fn
    visit_AsyncFunctionDef = _fn

    def visit_arg(self, node):
        node.annotation = None
        return node

    def visit_AnnAssign(self, node):
        # "x: int = 1" -> "x = 1"; a bare "x: int" (no value) only annotates, so it disappears
        if node.value is None:
            return None
        return ast.copy_location(ast.Assign(targets=[node.target], value=self.visit(node.value)), node)

    def visit_ImportFrom(self, node):
        return None if (node.module or "") in TYPING_MODULES else node

    def visit_Import(self, node):
        names = [a for a in node.names if a.name not in TYPING_MODULES]
        if not names:
            return None
        node.names = names
        return node

    def visit_If(self, node):
        # "if TYPE_CHECKING:" blocks only hold typing imports
        t = node.test
        if (isinstance(t, ast.Name) and t.id == "TYPE_CHECKING") or (isinstance(t, ast.Attribute) and t.attr == "TYPE_CHECKING"):
            return None
        return self.generic_visit(node)


def normalized(src):
    tree = ast.parse(src)
    tree = Strip().visit(tree)
    ast.fix_missing_locations(tree)
    return ast.dump(tree, annotate_fields=True, include_attributes=False)


def same(payload):
    try:
        ast.parse(payload["after"])
    except SyntaxError as e:
        return {"same": False, "syntax_error": f"line {e.lineno}: {e.msg}"}
    try:
        a, b = normalized(payload["before"]), normalized(payload["after"])
    except SyntaxError as e:
        return {"same": False, "syntax_error": f"original does not parse: {e.msg}"}
    return {"same": a == b}


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "scan":
        print(json.dumps(scan(sys.argv[2])))
    elif len(sys.argv) == 2 and sys.argv[1] == "same":
        print(json.dumps(same(json.loads(sys.stdin.buffer.read().decode("utf-8")))))
    elif len(sys.argv) == 2 and sys.argv[1] == "syntax":
        src = sys.stdin.buffer.read().decode("utf-8")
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
