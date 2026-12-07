import { describe, expect, it } from "vitest";
import { AstEngine, detectLanguage } from "../src/context/ast-engine.js";

describe("AstEngine (real web-tree-sitter WASM)", () => {
  const engine = new AstEngine();

  it("detects supported languages from file paths", () => {
    expect(detectLanguage("src/auth.ts")).toBe("typescript");
    expect(detectLanguage("src/Button.tsx")).toBe("tsx");
    expect(detectLanguage("scripts/run.py")).toBe("python");
    expect(detectLanguage("cmd/server/main.go")).toBe("go");
    expect(detectLanguage("src/lib.rs")).toBe("rust");
    expect(detectLanguage("Main.java")).toBe("java");
    expect(detectLanguage(".github/workflows/ci.yml")).toBe("yaml");
    expect(detectLanguage("README.md")).toBe("unknown");
  });

  it("extracts TypeScript symbols, exports, imports, complexity, and nesting", async () => {
    const code = `
import { db } from "../infra/db.js";
import type { User } from "./types.js";

export interface Session {
  id: string;
}

export function processOrder(a: number, b: number, c = 1, d?: string) {
  if (a > 0) {
    for (let i = 0; i < b; i++) {
      if (i % 2 === 0 && c > 0) {
        while (a > 10) {
          a--;
        }
      }
    }
  }
  return a || c;
}

function internalHelper(x: number) {
  return x + 1;
}
`;
    const analysis = await engine.analyzeFile("src/domain/order.ts", code);
    expect(analysis.parsedWithTreeSitter).toBe(true);
    expect(analysis.imports.map((i) => i.source)).toEqual([
      "../infra/db.js",
      "./types.js",
    ]);

    const processOrder = analysis.symbols.find((s) => s.name === "processOrder");
    expect(processOrder).toBeDefined();
    expect(processOrder?.exported).toBe(true);
    expect(processOrder?.paramCount).toBe(4);
    expect(processOrder?.requiredParamCount).toBe(2);
    // 1 base + if + for + if + && + while + || = 7
    expect(processOrder?.cyclomaticComplexity).toBe(7);
    // if -> for -> if -> while = 4
    expect(processOrder?.maxNestingDepth).toBe(4);

    const helper = analysis.symbols.find((s) => s.name === "internalHelper");
    expect(helper?.exported).toBe(false);
    expect(helper?.cyclomaticComplexity).toBe(1);
  });

  it("extracts Python and Go symbols, imports, and visibility conventions", async () => {
    const pyCode = `
import os
from app.db import Session

class PaymentService:
    def charge(self, amount, currency="USD"):
        if amount <= 0 or not currency:
            raise ValueError("invalid")
        return amount

def _private_helper():
    pass
`;
    const py = await engine.analyzeFile("services/payment.py", pyCode);
    expect(py.parsedWithTreeSitter).toBe(true);
    expect(py.imports.map((i) => i.source)).toEqual(["os", "app.db"]);
    const charge = py.symbols.find((s) => s.name === "charge");
    expect(charge).toMatchObject({
      kind: "method",
      exported: true,
      paramCount: 2, // skips self
      requiredParamCount: 1, // currency has default
    });
    expect(charge?.cyclomaticComplexity).toBe(3); // 1 + if + or

    const priv = py.symbols.find((s) => s.name === "_private_helper");
    expect(priv?.exported).toBe(false);

    const goCode = `
package auth

import (
  "crypto/sha256"
  "fmt"
)

func VerifyToken(token string, secret string) bool {
  if token == "" || secret == "" {
    return false
  }
  return fmt.Sprintf("%x", sha256.Sum256([]byte(token))) != ""
}

func internalCheck(x int) int {
  return x
}
`;
    const go = await engine.analyzeFile("pkg/auth/verify.go", goCode);
    expect(go.parsedWithTreeSitter).toBe(true);
    expect(go.imports.map((i) => i.source)).toEqual(["crypto/sha256", "fmt"]);
    expect(go.symbols.find((s) => s.name === "VerifyToken")?.exported).toBe(true);
    expect(go.symbols.find((s) => s.name === "internalCheck")?.exported).toBe(false);
  });

  it("executes custom Tree-sitter S-expression queries", async () => {
    const code = `
export function dangerous(input: string) {
  return eval(input);
}
`;
    const matches = await engine.runQuery(
      "src/eval.ts",
      code,
      `(call_expression function: (identifier) @fn (#eq? @fn "eval")) @match`,
      "match"
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]?.startLine).toBe(3);
    expect(matches[0]?.text).toBe("eval(input)");
  });
});
