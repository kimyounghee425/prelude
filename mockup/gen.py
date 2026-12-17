"""파이썬 파일 하나 → 목업용 구조 데이터. LLM 없음, 주석·docstring 안 봄

python3 gen.py <레포> <파일> <출력 html>
규칙은 레포와 무관한 것만: 문법, 표준 라이브러리 표, 라이브러리 팩(SQLModel, httpx, Teams SDK)
ponytail: 목업용. 효과 분석은 이름·타입 표기 수준. 모르면 "?"로 남김
"""

import ast
import copy
import json
import sys
from pathlib import Path

HERE = Path(__file__).parent

# 효과 표 (레포와 무관)
MUTATORS = {"pop", "add", "discard", "append", "extend", "update", "clear", "remove", "setdefault", "insert", "popitem"}
FILE_METHODS = {"write_text", "write_bytes", "read_text", "read_bytes", "unlink", "mkdir", "rename", "touch"}
PURE_FUNCS = {"list", "dict", "set", "tuple", "len", "str", "int", "float", "bool", "isinstance", "enumerate",
              "next", "iter", "range", "sorted", "any", "all", "min", "max", "zip", "map", "filter", "repr", "type"}
PURE_MODULE_FUNCS = {"json": {"dumps", "loads"}, "re": {"compile", "match", "search"}, "base64": {"b64encode", "b64decode"},
                     "asyncio": {"sleep"}, "tempfile": {"gettempdir"}, "logging": {"getLogger"}}
HIGHER_ORDER = {"asyncio": {"to_thread", "create_task", "gather"}}
PURE_METHODS = {"strip", "lower", "upper", "replace", "split", "join", "startswith", "endswith", "encode", "decode",
                "format", "get", "items", "keys", "values", "copy", "group", "groups", "match", "search", "fullmatch",
                "order_by", "where", "limit"}
LOGGERS = {"logger", "logging", "log"}
# 라이브러리 팩: 타입 이름 → 종류, 종류별 메서드 효과 (없으면 효과 없음)
TYPES = {"Session": "db", "AsyncClient": "http", "Client": "http", "ActivityContext": "teams", "App": "teams"}
PACK = {
    "db": {**{m: "db_r" for m in ("get", "get_one", "exec", "execute", "scalars", "scalar", "query", "refresh")},
           **{m: "db_w" for m in ("add", "add_all", "delete", "commit", "flush", "merge")}},
    "http": {m: "http" for m in ("get", "post", "put", "patch", "delete", "request", "send", "stream")},
    "teams": {"send": "ext", "get_bot_token": "ext"},
    "http_resp": {}, "task": {}, "list": {}, "dict": {}, "lib": {},
}
PURE_LIB_FUNCS = {"select"}  # sqlmodel
PURE_LIBS = {"math", "uuid", "io", "PIL", "base64", "json", "re", "datetime", "itertools", "functools"}
PURE_METHODS |= {"desc", "asc"}  # ORM 정렬 식


def chain(node):
    """a.b().c → ('a', [('b', 호출), ('c', 아님)], 루트 노드)"""
    parts, called = [], False
    while True:
        if isinstance(node, ast.Call):
            called, node = True, node.func
        elif isinstance(node, ast.Attribute):
            parts.append((node.attr, called))
            called, node = False, node.value
        elif isinstance(node, ast.Subscript):
            called, node = False, node.value
        else:
            break
    return (node.id if isinstance(node, ast.Name) else None), parts[::-1], node


class Mod:
    """모듈 하나. 함수, 상수, 바뀌는 전역, import"""

    def __init__(self, repo: Path, path: Path):
        self.repo, self.path = repo, path
        self.src = path.read_text()
        self.tree = ast.parse(self.src)
        self.imports: dict[str, tuple] = {}  # 이름 → ("mod", 모듈) | ("from", 모듈, 이름)
        self.funcs: dict[str, ast.AST] = {}
        self.parent: dict[str, str] = {}  # 안쪽 함수 → 바깥 함수
        top: dict[str, list] = {}
        for node in self.tree.body:
            if isinstance(node, ast.Import):
                for a in node.names:
                    self.imports[a.asname or a.name.split(".")[0]] = ("mod", a.name)
            elif isinstance(node, ast.ImportFrom) and node.module:
                for a in node.names:
                    self.imports[a.asname or a.name] = ("from", node.module, a.name)
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for t in targets:
                    if isinstance(t, ast.Name):
                        top.setdefault(t.id, []).append(node.value)
        self.globals = set(top)

        def collect(body, outer=None):
            for node in body:
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    self.funcs[node.name] = node
                    if outer:
                        self.parent[node.name] = outer
                    collect(node.body, node.name)

        collect(self.tree.body)
        mutated = set()
        for node in ast.walk(self.tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in MUTATORS:
                if isinstance(node.func.value, ast.Name):
                    mutated.add(node.func.value.id)
            if isinstance(node, (ast.Assign, ast.AugAssign, ast.Delete)):
                for t in getattr(node, "targets", None) or [node.target]:
                    if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name):
                        mutated.add(t.value.id)
        self.state = {n for n in mutated if n in self.globals}
        # 상수: 한 번만 대입, 바뀌지 않음, 짧은 str/num/bool 리터럴
        self.consts = {}
        for name, values in top.items():
            if len(values) == 1 and name not in mutated and isinstance(values[0], ast.Constant):
                v = values[0].value
                if isinstance(v, (int, float, bool)) or (isinstance(v, str) and len(v) <= 20):
                    self.consts[name] = v


class Repo:
    def __init__(self, root: Path):
        self.root = root
        self.mods: dict[str, Mod | None] = {}
        self.memo: dict[tuple, tuple] = {}

    def mod(self, dotted: str) -> Mod | None:
        if dotted not in self.mods:
            base = self.root / Path(*dotted.split("."))
            path = next((p for p in (base.with_suffix(".py"), base / "__init__.py") if p.exists()), None)
            self.mods[dotted] = Mod(self.root, path) if path else None
        return self.mods[dotted]

    def const(self, mod: Mod, name: str):
        """이름이 상수면 값. 다른 모듈에서 가져온 상수도 따라감"""
        if name in mod.consts:
            return mod.consts[name]
        imp = mod.imports.get(name)
        if imp and imp[0] == "from":
            other = self.mod(imp[1])
            if other and imp[2] in other.consts:
                return other.consts[imp[2]]
        return None

    def func_effects(self, mod: Mod, name: str) -> tuple[set, list]:
        """함수의 효과 (안쪽 함수 제외, 호출한 프로젝트 함수까지). (효과, 모르는 이유)"""
        key = (str(mod.path), name)
        if key in self.memo:
            return self.memo[key]
        self.memo[key] = (set(), [])  # 순환 호출 방지
        fn = mod.funcs[name]
        fx, why = set(), []
        types = all_types(mod, name)
        for node in walk_own(fn.body):
            f, w = self.node_effects(mod, fn, types, node)
            fx |= f
            why += w
        self.memo[key] = (fx, why)
        return fx, why

    def node_effects(self, mod, fn, types, node) -> tuple[set, list]:
        """문장·식 노드 하나의 직접 효과 (안쪽 블록은 안 봄)"""
        fx, why = set(), []
        if isinstance(node, ast.Call):
            f, w = self.call_effects(mod, fn, types, node)
            fx |= f
            why += w
        targets = []
        if isinstance(node, ast.Assign):
            targets = node.targets
        elif isinstance(node, (ast.AugAssign, ast.AnnAssign)):
            targets = [node.target]
        elif isinstance(node, ast.Delete):
            targets = node.targets
        for t in targets:
            if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name) and t.value.id in mod.state:
                fx.add("mem")
        return fx, why

    def call_effects(self, mod, fn, types, call) -> tuple[set, list]:
        root, chained, root_node = chain(call.func)
        parts = [p for p, _ in chained]
        inner_calls = [p for p, c in chained[:-1] if c]
        text = ast.unparse(call.func)
        if not parts:  # f(...)
            if root in PURE_FUNCS or root in PURE_LIB_FUNCS:
                return set(), []
            if root == "open":
                return {"file"}, []
            if root in mod.funcs:
                return self.func_effects(mod, root)
            imp = mod.imports.get(root)
            if imp and imp[0] == "from":
                other = self.mod(imp[1])
                if other and imp[2] in other.funcs:
                    return self.func_effects(other, imp[2])
            if root and root[:1].isupper():  # 클래스 만들기
                return set(), []
            return {"unknown"}, [f"{text}()"]
        method = parts[-1]
        if root in LOGGERS:
            return set(), []
        if root in mod.state and len(parts) == 1:
            return ({"mem"}, []) if method in MUTATORS else (set(), [])
        if method in FILE_METHODS:
            return {"file"}, []
        imp = mod.imports.get(root)
        if imp and imp[1].split(".")[0] in PURE_LIBS:
            return set(), []
        if method in MUTATORS and root not in mod.state:
            return set(), []  # 지역 객체 바꾸기
        if imp and imp[0] == "mod" or (imp and imp[0] == "from" and self.mod(f"{imp[1]}.{imp[2]}")):
            dotted = imp[1] if imp[0] == "mod" else f"{imp[1]}.{imp[2]}"
            if method in HIGHER_ORDER.get(dotted, ()):
                return self.higher_order(mod, fn, types, call)
            if method in PURE_MODULE_FUNCS.get(dotted, ()):
                return set(), []
            other = self.mod(dotted)
            if other and len(parts) == 1:
                if method in other.funcs:
                    return self.func_effects(other, method)
                return set(), []  # 프로젝트 모듈의 클래스 등
            if len(parts) == 1 and method[:1].isupper():
                return set(), []
            if other is None and dotted.split(".")[0] in ("httpx", "requests") and method[:1].isupper():
                return set(), []
            return {"unknown"}, [f"{text}()"]
        kind = types.get(root)
        if kind:
            eff = PACK.get(kind, {}).get(method)
            return ({eff}, []) if eff else (set(), [])
        if method in PURE_METHODS and all(p in PURE_METHODS for p in inner_calls):
            return set(), []  # 필드 읽기 + 순수 메서드
        return {"unknown"}, [f"{text}()"]

    def higher_order(self, mod, fn, types, call):
        """asyncio.to_thread(f, ...) / create_task(f(...)) → f의 효과"""
        if not call.args:
            return set(), []
        first = call.args[0]
        if isinstance(first, ast.Name) and first.id in mod.funcs:
            return self.func_effects(mod, first.id)
        if isinstance(first, ast.Call):
            return self.call_effects(mod, fn, types, first)
        return {"unknown"}, [ast.unparse(first)]


def walk_own(body):
    """안쪽 함수 정의는 건너뛰는 walk"""
    stack = list(body)
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            continue
        yield node
        stack.extend(ast.iter_child_nodes(node))


def all_types(mod: Mod, name: str) -> dict[str, str]:
    """바깥 함수의 지역 타입 + 자기 것 (클로저)"""
    outer = mod.parent.get(name)
    return {**(all_types(mod, outer) if outer else {}), **local_types(mod, mod.funcs[name])}


def local_types(mod: Mod, fn) -> dict[str, str]:
    """이름 → 라이브러리 팩 종류. 타입 표기, with ... as, 대입에서"""
    types = {}

    def kind_of(expr):
        if isinstance(expr, ast.Subscript):
            expr = expr.value
        name = expr.attr if isinstance(expr, ast.Attribute) else getattr(expr, "id", None)
        return TYPES.get(name)

    def kind_of_value(v):
        if isinstance(v, ast.Await):
            v = v.value
        if isinstance(v, (ast.List, ast.ListComp)):
            return "list"
        if isinstance(v, (ast.Dict, ast.DictComp)):
            return "dict"
        if isinstance(v, ast.Call):
            root, chained, _ = chain(v.func)
            parts = [p for p, _ in chained]
            if not parts and root in ("list", "set"):
                return "list"
            if parts == ["create_task"]:
                return "task"
            if types.get(root) == "http":
                return "http_resp"
            k = kind_of(v.func)
            if k:
                return k
            name = v.func.attr if isinstance(v.func, ast.Attribute) else getattr(v.func, "id", "")
            imp = mod.imports.get(root or "")
            if imp and imp[1].split(".")[0] in PURE_LIBS:
                return "lib"
            if name[:1].isupper() and imp and not imp[1].startswith("app"):
                return "lib"
        return None

    for a in fn.args.args + fn.args.kwonlyargs:
        if a.annotation is not None and kind_of(a.annotation):
            types[a.arg] = kind_of(a.annotation)
    for node in walk_own(fn.body):
        if isinstance(node, (ast.With, ast.AsyncWith)):
            for item in node.items:
                if isinstance(item.optional_vars, ast.Name):
                    k = kind_of_value(item.context_expr)
                    if k:
                        types[item.optional_vars.id] = k
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            k = kind_of_value(node.value)
            if k:
                types[node.targets[0].id] = k
    for name, imp in mod.imports.items():  # 라이브러리 클래스 이름 자체
        if imp[0] == "from" and not imp[1].startswith("app"):
            if name in TYPES:
                types[name] = TYPES[name]
            elif imp[1].startswith("microsoft_teams"):
                types[name] = "lib"
    return types


class Short(ast.NodeTransformer):
    def visit_Constant(self, n):
        if isinstance(n.value, str) and len(n.value) > 16:
            return ast.copy_location(ast.Constant(n.value[:12] + "…"), n)
        return n

    def visit_JoinedStr(self, n):
        return ast.copy_location(ast.Name('f"…"'), n)


SRC = ""  # 지금 보는 파일 원문


def short(expr, limit=56) -> str:
    """원문 글자 그대로. 길면 긴 문자열, 호출 인자를 …로. 그래도 길면 자름"""
    seg = ast.get_source_segment(SRC, expr) or ""
    if seg and "\n" not in seg and len(seg) <= limit:
        return seg
    s = ast.unparse(expr)
    if len(s) <= limit:
        return s
    e = Short().visit(copy.deepcopy(expr))
    s = ast.unparse(e)
    if len(s) <= limit:
        return s
    for node in ast.walk(e):  # 바깥 호출부터
        if isinstance(node, ast.Call) and (node.args or node.keywords) and len(ast.unparse(node)) > 22:
            node.args, node.keywords = [ast.Name("…")], []
    s = ast.unparse(e)
    return s if len(s) <= limit else s[: limit - 1] + "…"


def ends(stmts) -> bool:
    """마지막 문장이 return/raise (with 안쪽도 봄)"""
    if not stmts:
        return False
    last = stmts[-1]
    if isinstance(last, (ast.With, ast.AsyncWith)):
        return ends(last.body)
    return isinstance(last, (ast.Return, ast.Raise))


class Builder:
    def __init__(self, repo: Repo, mod: Mod):
        self.repo, self.mod = repo, mod

    def function(self, name):
        fn = self.mod.funcs[name]
        self.fn, self.types = fn, all_types(self.mod, name)
        self.assigns = self.count_assigns(fn)
        self.hinted = set()
        self.consts_param = param_constants(self.repo, self.mod, name)
        body = [s for s in fn.body if not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant))]
        rows, hidden = self.top(body)
        fx, why = self.repo.func_effects(self.mod, name)
        exits = sum(isinstance(n, (ast.Return, ast.Raise)) for n in walk_own(fn.body))
        args = ", ".join(a.arg for a in fn.args.args)
        return {
            "name": name, "sig": f"{name}({args})", "a": fn.lineno, "b": fn.end_lineno,
            "async": isinstance(fn, ast.AsyncFunctionDef), "parent": self.mod.parent.get(name),
            "exits": exits, "falls": not ends(fn.body), "fx": sorted(fx), "why": sorted(set(why)),
            "rows": rows, "hidden": hidden, "words": sorted(self.words(fn)),
        }

    def count_assigns(self, fn):
        counts = {}
        for node in walk_own(fn.body):
            targets = []
            if isinstance(node, ast.Assign):
                targets = node.targets
            elif isinstance(node, (ast.AugAssign, ast.AnnAssign, ast.For, ast.AsyncFor)):
                targets = [node.target]
            elif isinstance(node, ast.withitem) and node.optional_vars is not None:
                targets = [node.optional_vars]
            for t in targets:
                for n in ast.walk(t):
                    if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
                        counts.setdefault(n.id, []).append(node)
        return counts

    def top(self, body):
        """함수 맨 위 단계: 준비 / 먼저 거르는 것들 / 갈래 / 이어서"""
        guard = lambda s: isinstance(s, ast.If) and not s.orelse and ends(s.body)
        first = next((i for i, s in enumerate(body) if guard(s)), None)
        rows, hidden = [], 0
        if first is None:
            return self.block(body, top=True)
        last = first
        while last + 1 < len(body) and guard(body[last + 1]):
            last += 1
        setup, rows_setup = body[:first], []
        if setup:
            rows_setup, h = self.block(setup)
            hidden += h
            if rows_setup:
                rows.append({"group": "setup", "rows": rows_setup})
        guards = []
        for s in body[first:last + 1]:
            r, h = self.block([s])
            hidden += h
            guards += r
        rows.append({"group": "guards", "rows": guards})
        rest, h = self.block(body[last + 1:], top=True)
        hidden += h
        rows += rest
        return rows, hidden

    def block(self, stmts, top=False):
        rows, hidden = [], 0
        i = 0
        while i < len(stmts):
            s = stmts[i]
            r, h = self.stmt(s)
            hidden += h
            if r is None:
                i += 1
                continue
            if r.get("kind") == "flat":
                rows += r["rows"]
                i += 1
                continue
            # 일부 갈래만 끝나지 않고 뒤에 문장이 있으면: 갈래 + 이어서
            if top and r.get("kind") == "branch" and len(r["arms"]) > 1 and i + 1 < len(stmts):
                open_arms = [n for n, arm in enumerate(r["arms"], 1) if not arm["end"]]
                if open_arms and len(open_arms) < len(r["arms"]):
                    rows.append({"group": "chain", "rows": [r]})
                    tail, h = self.block(stmts[i + 1:])
                    hidden += h
                    rows.append({"group": "then", "from": open_arms, "rows": tail})
                    return rows, hidden
            rows.append(r)
            i += 1
        return rows, hidden

    def fx(self, node):
        fx, why = set(), []
        for n in walk_own([node]):
            f, w = self.repo.node_effects(self.mod, self.fn, self.types, n)
            fx |= f
            why += w
        return sorted(fx), sorted(set(why))

    def row(self, kind, text, node, a=None, b=None, fx_node=None, **extra):
        fx, why = self.fx(fx_node if fx_node is not None else node)
        act = self.act(node) if kind in ("stmt", "return") and fx else None
        return {"kind": kind, "text": text, "a": a or node.lineno, "b": b or node.end_lineno,
                "fx": fx, "why": why, **({"act": act} if act else {}), **extra}

    def act(self, s):
        """문장의 동작 이름: 바뀌는 전역이면 NAME[…] =, 아니면 효과 있는 가장 바깥 호출"""
        value = s
        if isinstance(s, (ast.Assign, ast.AugAssign, ast.AnnAssign)):
            for t in (s.targets if isinstance(s, ast.Assign) else [s.target]):
                if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name) and t.value.id in self.mod.state:
                    return f"{t.value.id}[…] ="
            value = s.value
        elif isinstance(s, ast.Expr):
            value = s.value
        for n in ast.walk(value):  # 바깥부터
            if not isinstance(n, ast.Call):
                continue
            if not self.repo.call_effects(self.mod, self.fn, self.types, n)[0]:
                continue
            name = ast.unparse(n.func)
            if name in ("asyncio.to_thread", "asyncio.create_task") and n.args:
                arg = n.args[0]
                name = ast.unparse(arg.func if isinstance(arg, ast.Call) else arg)
            return ".".join(name.split(".")[-2:])
        return None

    def stmt(self, s):
        """문장 하나 → 행 하나 (없으면 None, 숨긴 줄 수)"""
        lines = s.end_lineno - s.lineno + 1
        if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return {"kind": "def", "text": f"def {s.name}(…)", "a": s.lineno, "b": s.end_lineno,
                    "fx": [], "why": [], "ref": s.name}, 0
        if isinstance(s, (ast.Global, ast.Nonlocal, ast.Pass)):
            return None, 0
        if isinstance(s, (ast.Assign, ast.AugAssign, ast.AnnAssign)):
            fx, _ = self.fx(s)
            if not fx:
                return None, lines
            return self.row("stmt", short(s), s), 0
        if isinstance(s, ast.Expr):
            if isinstance(s.value, ast.Constant):
                return None, 0
            fx, _ = self.fx(s)
            if not fx:
                return None, lines
            return self.row("stmt", short(s.value), s), 0
        if isinstance(s, ast.Return):
            return self.row("return", "return" + (" " + short(s.value) if s.value else ""), s, end=True), 0
        if isinstance(s, ast.Raise):
            return self.row("raise", "raise" + (" " + short(s.exc) if s.exc else ""), s, end=True), 0
        if isinstance(s, (ast.Break, ast.Continue)):
            return self.row("stmt", ast.unparse(s), s), 0
        if isinstance(s, ast.If):
            return self.branch(s), 0
        if isinstance(s, (ast.For, ast.AsyncFor)):
            kids, h = self.block(s.body)
            kw = "async for" if isinstance(s, ast.AsyncFor) else "for"
            text = f"{kw} {ast.unparse(s.target)} in {short(s.iter, 40)}"
            return self.row("loop", text, s, b=s.end_lineno, fx_node=s.iter, kids=kids, hidden=h,
                            end=False), 0
        if isinstance(s, ast.While):
            kids, h = self.block(s.body)
            return self.row("loop", f"while {short(s.test, 50)}", s, fx_node=s.test, kids=kids, hidden=h,
                            end=False), 0
        if isinstance(s, (ast.With, ast.AsyncWith)):  # with는 걷어내고 안쪽만
            return self.inline(s.body)
        if isinstance(s, ast.Try):
            arms = []
            kids, h = self.block(s.body)
            arms.append({"kw": "try", "test": "", "a": s.lineno, "b": s.body[-1].end_lineno, "kids": kids,
                         "hidden": h, "end": ends(s.body)})
            for hnd in s.handlers:
                kids, h = self.block(hnd.body)
                t = ast.unparse(hnd.type) if hnd.type else ""
                arms.append({"kw": "except", "test": t, "a": hnd.lineno, "b": hnd.end_lineno, "kids": kids,
                             "hidden": h, "end": ends(hnd.body)})
            if s.finalbody:
                kids, h = self.block(s.finalbody)
                arms.append({"kw": "finally", "test": "", "a": s.finalbody[0].lineno - 1,
                             "b": s.finalbody[-1].end_lineno, "kids": kids, "hidden": h, "end": False})
            return {"kind": "branch", "arms": arms, "a": s.lineno, "b": s.end_lineno}, 0
        return self.row("stmt", short(s), s), 0

    def inline(self, body):
        rows, hidden = self.block(body)
        if not rows:
            return None, hidden
        return {"kind": "flat", "rows": rows}, hidden

    def branch(self, s):
        arms, node, kw = [], s, "if"
        while True:
            kids, h = self.block(node.body)
            arms.append({"kw": kw, "test": short(node.test, 90), "a": node.lineno, "b": node.body[-1].end_lineno,
                         "kids": kids, "hidden": h, "end": ends(node.body), "fx": self.fx(node.test)[0],
                         "why": self.fx(node.test)[1], **self.notes(node.test)})
            if len(node.orelse) == 1 and isinstance(node.orelse[0], ast.If):
                node, kw = node.orelse[0], "elif"
                continue
            if node.orelse:
                kids, h = self.block(node.orelse)
                arms.append({"kw": "else", "test": "", "a": node.orelse[0].lineno - 1, "b": node.orelse[-1].end_lineno,
                             "kids": kids, "hidden": h, "end": ends(node.orelse)})
            break
        return {"kind": "branch", "arms": arms, "a": s.lineno, "b": s.end_lineno}

    def notes(self, test):
        """조건 옆 표시: 멀리서 정한 지역 변수, 늘 같은 값이 오는 매개변수"""
        out = {}
        for n in ast.walk(test):
            if not isinstance(n, ast.Name):
                continue
            defs = self.assigns.get(n.id, [])
            if len(defs) == 1 and n.id not in self.hinted and defs[0] in self.fn.body:
                d = defs[0]
                if test.lineno - d.end_lineno > 2 and isinstance(d, ast.Assign):
                    rhs = short(d.value, 70)
                    if len(rhs) <= 70:
                        out["def"] = {"text": f"{n.id} = {rhs}", "line": d.lineno}
                        self.hinted.add(n.id)
        names = [test] if isinstance(test, ast.Name) else (
            [test.operand] if isinstance(test, ast.UnaryOp) and isinstance(test.operand, ast.Name) else [])
        for n in names:
            if n.id in self.consts_param:
                value, lines = self.consts_param[n.id]
                out["dead"] = {"param": n.id, "value": repr(value), "lines": lines}
        return out

    def words(self, fn):
        """용어 줄 후보: 매개변수, 지역 변수, 이 파일 함수, 바뀌는 전역. 라이브러리 타입·짧은 이름·상수는 뺌"""
        names = {a.arg for a in fn.args.args} | set(self.assigns)
        for n in walk_own(fn.body):
            if isinstance(n, ast.Name) and (n.id in self.mod.funcs or n.id in self.mod.state):
                names.add(n.id)
            if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and self.repo.mod_of(self.mod, n.value.id):
                names.add(n.attr)
        names.add(fn.name)
        return {n for n in names if len(n) > 2 and self.types.get(n) not in ("db", "http", "http_resp", "teams", "task", "lib")
                and self.repo.const(self.mod, n) is None and n not in ("self", "_")}


def mod_of(self, mod, name):
    imp = mod.imports.get(name)
    if not imp:
        return None
    dotted = imp[1] if imp[0] == "mod" else f"{imp[1]}.{imp[2]}"
    return self.mod(dotted)


Repo.mod_of = mod_of


def app_files(repo: Repo):
    return [p for p in (repo.root / "app").rglob("*.py")]


def param_constants(repo: Repo, mod: Mod, name: str) -> dict:
    """제품 코드(app/)의 모든 호출이 같은 리터럴을 넘기는 매개변수. 이름 → (값, 호출 줄)"""
    fn = mod.funcs[name]
    if name in mod.parent:
        return {}
    params = [a.arg for a in fn.args.args]
    seen: dict[str, list] = {}
    sites = 0
    for path in app_files(repo):
        tree = ast.parse(path.read_text())
        for n in ast.walk(tree):
            if not isinstance(n, ast.Call):
                continue
            f = n.func
            hit = (isinstance(f, ast.Name) and f.id == name and path == mod.path) or (
                isinstance(f, ast.Attribute) and f.attr == name and path != mod.path)
            if not hit:
                continue
            sites += 1
            for i, arg in enumerate(n.args):
                if i < len(params):
                    seen.setdefault(params[i], []).append((arg, n.lineno, path))
            for kw in n.keywords:
                if kw.arg in params:
                    seen.setdefault(kw.arg, []).append((kw.value, n.lineno, path))
    out = {}
    for p, uses in seen.items():
        if len(uses) == sites and sites and all(isinstance(u[0], ast.Constant) for u in uses):
            values = {repr(u[0].value) for u in uses}
            if len(values) == 1:
                lines = [f"{u[2].relative_to(repo.root)}:{u[1]}" for u in uses]
                out[p] = (uses[0][0].value, lines)
    return out


def callers(repo: Repo, mod: Mod) -> dict[str, list]:
    """함수 → 부르는 곳 (함수 이름, 방식). 값으로 넘기기와 데코레이터 등록 포함"""
    out: dict[str, list] = {n: [] for n in mod.funcs}
    rel = mod.path.relative_to(repo.root)
    for path in app_files(repo):
        tree = ast.parse(path.read_text())
        same = path == mod.path

        def visit(node, owner):
            for child in ast.iter_child_nodes(node):
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    if same and child.name in out:
                        for d in child.decorator_list:
                            out[child.name].append({"by": ast.unparse(d), "how": "decorator", "line": d.lineno})
                    visit(child, child.name)
                    continue
                if isinstance(child, ast.Call):
                    f = child.func
                    target = f.id if same and isinstance(f, ast.Name) else (
                        f.attr if not same and isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name)
                        and f.value.id == rel.stem else None)
                    if target in out:
                        where = owner if same else f"{path.relative_to(repo.root)}"
                        out[target].append({"by": where, "how": "call", "line": child.lineno})
                    if same:
                        for arg in child.args:
                            if isinstance(arg, ast.Name) and arg.id in out:
                                out[arg.id].append({"by": owner, "how": ast.unparse(f), "line": child.lineno})
                visit(child, owner)

        visit(tree, "(module)")
    return out


def main():
    root, target, html_out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
    repo = Repo(root)
    dotted = target.removesuffix(".py").replace("/", ".")
    mod = repo.mod(dotted)
    global SRC
    SRC = mod.src
    b = Builder(repo, mod)
    funcs = [b.function(n) for n in sorted(mod.funcs, key=lambda n: mod.funcs[n].lineno)]
    by = callers(repo, mod)
    for f in funcs:
        f["callers"] = by[f["name"]]
    # 상수 표 (이 파일에 나오는 이름 → 값)
    consts = {}
    for n in ast.walk(mod.tree):
        if isinstance(n, ast.Name):
            v = repo.const(mod, n.id)
            if v is not None:
                consts[n.id] = v
    # 전역 상태: 파일로도 남는지 (X.write_text(...이름...))
    saved = {}
    for n in ast.walk(mod.tree):
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr in FILE_METHODS:
            for m in ast.walk(n):
                if isinstance(m, ast.Name) and m.id in mod.state:
                    saved.setdefault(m.id, n.lineno)
    first = {t.id: n.lineno for n in mod.tree.body if isinstance(n, ast.Assign) for t in n.targets if isinstance(t, ast.Name)}
    state = [{"name": s, "saved": s in saved} for s in sorted(mod.state, key=lambda s: first.get(s, 0))]
    # 주요 흐름: 진입점(데코레이터)에서 가장 큰 호출 대상을 따라감. 지금의 절반보다 작으면 멈춤
    size = {f["name"]: f["b"] - f["a"] for f in funcs}
    calls = {f["name"]: [c["by"] for c in f["callers"]] for f in funcs}
    callees = {n: [m for m, bys in calls.items() if n in bys] for n in size}
    entries = [f["name"] for f in funcs if any(c["how"] == "decorator" for c in f["callers"])]
    flow = []
    for e in entries:
        path, cur = [e], e
        while True:
            nxt = max(callees[cur], key=lambda m: size[m], default=None)
            if not nxt or nxt in path or size[nxt] < size[cur] / 2:
                break
            path.append(nxt)
            cur = nxt
        flow.append({"entry": e, "via": "@" + next(c["by"] for c in by[e] if c["how"] == "decorator"), "path": path})
    carriers = set(mod.state) | set(mod.funcs)
    for n in ast.walk(mod.tree):
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and repo.mod_of(mod, n.value.id):
            carriers.add(n.attr)
    data = {"repo": root.name, "lang": "py", "carriers": sorted(carriers), "file": target, "lines": len(mod.src.splitlines()), "funcs": funcs, "consts": consts,
            "state": state, "flow": flow}
    template = (HERE / "template.html").read_text()
    glossary = (HERE / "glossary.json").read_text()
    assert "</script" not in mod.src
    html = (template.replace("__DATA__", json.dumps(data, ensure_ascii=False))
            .replace("__GLOSSARY__", glossary).replace("__SRC__", mod.src))
    html_out.write_text(html)
    print(f"{len(funcs)} functions → {html_out}")


if __name__ == "__main__":
    main()
