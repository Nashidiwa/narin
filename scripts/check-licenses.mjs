import fs from "node:fs";
import path from "node:path";

export const ALLOWED_SPDX_LICENSES = new Set([
  "MIT",
  "ISC",
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "MPL-2.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "CC0-1.0",
  "Unlicense"
]);

export const BANNED_PACKAGE_NAMES = new Set(["discord.js"]);

export const BANNED_LICENSE_PATTERNS = [
  /MPL-2\.0-no-copyleft-exception/i,
  /\bSSPL\b/i,
  /\bBSL\b/i,
  /\bBUSL\b/i,
  /\bGPL-2\.0-only\b/i,
  /Commons[\s_-]*Clause/i
];

function extractLicenseString(rawLicense) {
  if (typeof rawLicense === "string") {
    return rawLicense.trim();
  }
  if (rawLicense && typeof rawLicense === "object" && typeof rawLicense.type === "string") {
    return rawLicense.type.trim();
  }
  return "";
}

function tokenizeSpdx(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i += 1;
      continue;
    }
    let j = i;
    while (j < expr.length && !/[\s()]/.test(expr[j])) {
      j += 1;
    }
    tokens.push(expr.slice(i, j));
    i = j;
  }
  return tokens;
}

function parseSpdxFactor(tokens, state) {
  const tok = tokens[state.pos];
  if (tok === undefined) {
    return false;
  }
  if (tok === "(") {
    state.pos += 1;
    const inner = parseSpdxOr(tokens, state);
    if (tokens[state.pos] !== ")") {
      return false;
    }
    state.pos += 1;
    return inner;
  }
  if (tok === ")" || tok === "AND" || tok === "OR") {
    return false;
  }
  state.pos += 1;
  return ALLOWED_SPDX_LICENSES.has(tok);
}

function parseSpdxAnd(tokens, state) {
  let ok = parseSpdxFactor(tokens, state);
  while (tokens[state.pos] === "AND") {
    state.pos += 1;
    const right = parseSpdxFactor(tokens, state);
    ok = ok && right;
  }
  return ok;
}

function parseSpdxOr(tokens, state) {
  let ok = parseSpdxAnd(tokens, state);
  while (tokens[state.pos] === "OR") {
    state.pos += 1;
    const right = parseSpdxAnd(tokens, state);
    ok = ok || right;
  }
  return ok;
}

export function isLicenseExpressionAllowed(rawLicense) {
  const expr = extractLicenseString(rawLicense);
  if (!expr) {
    return { allowed: false, reason: "Missing license metadata" };
  }
  for (const bannedPattern of BANNED_LICENSE_PATTERNS) {
    if (bannedPattern.test(expr)) {
      return { allowed: false, reason: `Explicitly banned license "${expr}"` };
    }
  }
  const tokens = tokenizeSpdx(expr);
  if (tokens.length === 0) {
    return { allowed: false, reason: "Empty license expression" };
  }
  const state = { pos: 0 };
  const allowed = parseSpdxOr(tokens, state) && state.pos === tokens.length;
  if (!allowed) {
    return { allowed: false, reason: `License "${expr}" is outside strict allowlist` };
  }
  return { allowed: true, expr };
}

function collectInstalledPackages(nodeModulesDir) {
  const found = [];
  if (!fs.existsSync(nodeModulesDir)) {
    return found;
  }

  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      if (entry.name.startsWith(".")) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.name.startsWith("@")) {
        walk(fullPath);
        continue;
      }
      const pkgJsonPath = path.join(fullPath, "package.json");
      if (fs.existsSync(pkgJsonPath)) {
        found.push({ dir: fullPath, pkgJsonPath });
      }
      const nestedNm = path.join(fullPath, "node_modules");
      if (fs.existsSync(nestedNm)) {
        walk(nestedNm);
      }
    }
  };

  walk(nodeModulesDir);
  return found;
}

function scanPackageLicenseAndNoticeFiles(pkgDir, depth = 0) {
  const licenseFiles = [];
  const noticeFiles = [];
  if (depth > 4) {
    return { licenseFiles, noticeFiles };
  }
  const entries = fs.readdirSync(pkgDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") {
      continue;
    }
    const fullPath = path.join(pkgDir, entry.name);
    if (entry.isDirectory()) {
      const nested = scanPackageLicenseAndNoticeFiles(fullPath, depth + 1);
      licenseFiles.push(...nested.licenseFiles);
      noticeFiles.push(...nested.noticeFiles);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (/^license(?:\.|$)/i.test(entry.name)) {
      licenseFiles.push(fullPath);
    } else if (/^notice(?:\.(?:txt|md))?$/i.test(entry.name) || /thirdpartynotice/i.test(entry.name)) {
      noticeFiles.push(fullPath);
    }
  }
  return { licenseFiles, noticeFiles };
}

function checkApacheNoticePreservation(pkgDir, pkgName, rootDir = process.cwd()) {
  const { licenseFiles, noticeFiles } = scanPackageLicenseAndNoticeFiles(pkgDir, 0);

  if (licenseFiles.length === 0 && noticeFiles.length === 0) {
    return {
      ok: false,
      error: `Apache-2.0 package "${pkgName}" is missing LICENSE/NOTICE file for attribution preservation`
    };
  }

  const preservedNotices = [];
  for (const noticePath of noticeFiles) {
    const noticeName = path.relative(pkgDir, noticePath);
    try {
      const content = fs.readFileSync(noticePath, "utf8").trim();
      if (content.length === 0) {
        return {
          ok: false,
          error: `Apache-2.0 NOTICE file "${noticeName}" in "${pkgName}" is empty`
        };
      }
      preservedNotices.push(path.relative(rootDir, noticePath));
    } catch (err) {
      return {
        ok: false,
        error: `Unable to read Apache-2.0 NOTICE file "${noticeName}" in "${pkgName}": ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  return { ok: true, preservedNotices };
}

export function auditLicenses(rootDir = process.cwd()) {
  const violations = [];
  const noticesToPreserve = [];
  let auditedLockPackages = 0;
  let auditedNodeModules = 0;

  const pkgJsonPath = path.join(rootDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(`Missing package.json at ${pkgJsonPath}`);
  }
  const rootPkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const rootCheck = isLicenseExpressionAllowed(rootPkg.license);
  if (!rootCheck.allowed) {
    violations.push(`root package.json: ${rootCheck.reason}`);
  }

  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    const deps = rootPkg[section] ?? {};
    for (const depName of Object.keys(deps)) {
      if (BANNED_PACKAGE_NAMES.has(depName)) {
        violations.push(`package.json ${section}: banned package "${depName}"`);
      }
    }
  }

  const devPackagePaths = new Set();
  const runtimeApacheNotices = [];
  const lockPath = path.join(rootDir, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const packages = lock.packages ?? {};
    for (const [pkgPath, meta] of Object.entries(packages)) {
      if (!pkgPath) {
        continue;
      }
      if (meta && meta.dev === true) {
        devPackagePaths.add(pkgPath.replace(/\\/g, "/"));
      }
      auditedLockPackages += 1;
      const pkgName = pkgPath.replace(/^.*node_modules\//, "");
      if (BANNED_PACKAGE_NAMES.has(pkgName)) {
        violations.push(`package-lock.json (${pkgPath}): banned package "${pkgName}"`);
      }
      const check = isLicenseExpressionAllowed(meta.license);
      if (!check.allowed) {
        violations.push(`package-lock.json (${pkgPath}): ${check.reason}`);
      }
    }
  }

  const nodeModulesDir = path.join(rootDir, "node_modules");
  const installed = collectInstalledPackages(nodeModulesDir);
  for (const item of installed) {
    auditedNodeModules += 1;
    const pkg = JSON.parse(fs.readFileSync(item.pkgJsonPath, "utf8"));
    const pkgName = typeof pkg.name === "string" ? pkg.name : path.relative(nodeModulesDir, item.dir);
    if (BANNED_PACKAGE_NAMES.has(pkgName)) {
      violations.push(`node_modules (${pkgName}): banned package "${pkgName}"`);
    }
    const check = isLicenseExpressionAllowed(pkg.license);
    if (!check.allowed) {
      violations.push(`node_modules (${pkgName}): ${check.reason}`);
    } else if (/\bApache-2\.0\b/.test(check.expr)) {
      const noticeResult = checkApacheNoticePreservation(item.dir, pkgName, rootDir);
      if (!noticeResult.ok) {
        violations.push(noticeResult.error);
      } else if (noticeResult.preservedNotices.length > 0) {
        noticesToPreserve.push(...noticeResult.preservedNotices);
        const relPosixPath = path.relative(rootDir, item.dir).replace(/\\/g, "/");
        if (!devPackagePaths.has(relPosixPath)) {
          runtimeApacheNotices.push(...noticeResult.preservedNotices);
        }
      }
    }
  }

  if (auditedLockPackages > 0 && auditedNodeModules === 0) {
    violations.push("node_modules directory is missing or empty while package-lock.json declares packages");
  }

  if (runtimeApacheNotices.length > 0) {
    const rootNoticePath = path.join(rootDir, "NOTICE");
    const hasRootNotice =
      fs.existsSync(rootNoticePath) && fs.readFileSync(rootNoticePath, "utf8").trim().length > 0;
    if (!hasRootNotice) {
      violations.push(
        `Root NOTICE file is required to preserve runtime Apache-2.0 NOTICE(s): ${runtimeApacheNotices.join(", ")}`
      );
    }
  }

  return {
    ok: violations.length === 0,
    auditedLockPackages,
    auditedNodeModules,
    noticesToPreserve,
    violations
  };
}

function main() {
  const result = auditLicenses(process.cwd());
  if (!result.ok) {
    process.stderr.write("License audit FAILED:\n");
    for (const v of result.violations) {
      process.stderr.write(`  - ${v}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `License audit PASSED (lockfile packages: ${result.auditedLockPackages}, installed node_modules: ${result.auditedNodeModules}, Apache-2.0 NOTICE files verified: ${result.noticesToPreserve.length}).\n`
  );
  if (result.noticesToPreserve.length > 0) {
    for (const noticePath of result.noticesToPreserve) {
      process.stdout.write(`  NOTICE preserved: ${noticePath}\n`);
    }
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isEntrypoint) {
  main();
}
