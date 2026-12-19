"""Evaluate a small numeric subset of Python. Never execute submitted code."""
import ast
import json
import math
import operator
import statistics
import sys


ops = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
       ast.Div: operator.truediv, ast.FloorDiv: operator.floordiv,
       ast.Mod: operator.mod, ast.Pow: operator.pow}
functions = {f.__name__: f for f in (abs, min, max, sum, round, len, math.ceil,
             math.floor, math.sqrt, math.sin, math.cos, math.log, math.log10,
             statistics.mean, statistics.median, statistics.stdev)}
values = {"pi": math.pi, "e": math.e}


def number(x):
    if type(x) not in (int, float) or not math.isfinite(x) or abs(x) > 1e100:
        raise ValueError("number out of range")
    # Results and scratch values round-trip through JavaScript numbers.
    if type(x) is int and abs(x) > 2**53 - 1:
        raise ValueError("integer would lose precision in the chat")
    return x


def calculate(node):
    if isinstance(node, ast.Constant):
        return number(node.value)
    if isinstance(node, ast.Name):
        return values[node.id]
    if isinstance(node, (ast.List, ast.Tuple)):
        return [number(calculate(el)) for el in node.elts]
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
        return number(calculate(node.operand)) * (-1 if isinstance(node.op, ast.USub) else 1)
    if isinstance(node, ast.BinOp) and type(node.op) in ops:
        a, b = number(calculate(node.left)), number(calculate(node.right))
        if isinstance(node.op, ast.Pow) and abs(b) > 100:
            raise ValueError("power out of range")
        return number(ops[type(node.op)](a, b))
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords:
        args = [calculate(arg) for arg in node.args]
        return number(functions[node.func.id](*args))
    raise ValueError("unsupported syntax")


def main():
    request = json.load(sys.stdin)
    for name, value in request["variables"].items():
        values[name] = number(value)
    tree = ast.parse(request["script"])
    if sum(1 for _ in ast.walk(tree)) > 500:
        raise ValueError("script too long")
    output = []
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            values[stmt.targets[0].id] = calculate(stmt.value)
        elif isinstance(stmt, ast.Expr):
            expr = stmt.value
            if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Name) and expr.func.id == "print" and not expr.keywords:
                output.extend(number(calculate(arg)) for arg in expr.args)
            else:
                output.append(number(calculate(expr)))
        else:
            raise ValueError("only arithmetic and assignments are allowed")
    print(json.dumps({"output": output, "variables": {
        key: number(val) for key, val in values.items()
        if key not in ("pi", "e") and type(val) in (int, float)
    }}, allow_nan=False))


try:
    main()
except (ArithmeticError, LookupError, SyntaxError, TypeError, ValueError, RecursionError):
    sys.exit(1)
