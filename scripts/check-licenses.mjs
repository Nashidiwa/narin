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
    state.invalid = true;
    return false;
  }
  if (tok === "(") {
    state.pos += 1;
    const inner = parseSpdxOr(tokens, state);
    if (tokens[state.pos] !== ")") {
      state.invalid = true;
      return false;
    }
    state.pos += 1;
    return inner;
  }
  if (tok === ")" || tok === "AND" || tok === "OR") {
    state.invalid = true;
    return false;
  }
  state.pos += 1;
  if (BANNED_LICENSE_PATTERNS.some((re) => re.test(tok))) {
    return false;
  }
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
  const tokens = tokenizeSpdx(expr);
  if (tokens.length === 0) {
    return { allowed: false, reason: "Empty license expression" };
  }
  const state = { pos: 0, invalid: false };
  const allowed = parseSpdxOr(tokens, state) && !state.invalid && state.pos === tokens.length;
  if (!allowed) {
    return { allowed: false, reason: `License "${expr}" is outside strict allowlist` };
  }
  return { allowed: true, expr };
}

function extractNpmAliasTarget(spec) {
  if (typeof spec !== "string") {
    return null;
  }
  const trimmed = spec.trim();
  if (!trimmed.startsWith("npm:")) {
    return null;
  }
  const rest = trimmed.slice(4);
  if (rest.startsWith("@")) {
    const slashIdx = rest.indexOf("/");
    if (slashIdx <= 1) {
      return rest;
    }
    const atIdx = rest.indexOf("@", slashIdx + 1);
    return atIdx === -1 ? rest : rest.slice(0, atIdx);
  }
  const atIdx = rest.indexOf("@");
  return atIdx === -1 ? rest : rest.slice(0, atIdx);
}

function hasActiveMplExhibitB(text) {
  let normalized = text.replace(/\r\n/g, "\n");
  const isFullMpl20Text =
    /\bMozilla Public License\s+Version\s+2\.0\b/i.test(normalized) &&
    /\b1\.\s+Definitions\b/i.test(normalized) &&
    /\b13\.\s+Miscellaneous\b/i.test(normalized);
  if (isFullMpl20Text) {
    normalized = normalized
      .replace(/1\.6\.\s*"Incompatible With Secondary Licenses"[\s\S]*?(?=\n\s*1\.7\.)/i, "")
      .replace(/3\.3\.[\s\S]*?(?=\n\s*(?:3\.4\.|4\.|13\.))/i, "")
      .replace(
        /Exhibit B\s*[-\u2013\u2014]\s*"Incompatible With Secondary Licenses"\s*Notice[\s\S]*?defined by the Mozilla Public License,\s*v\.\s*2\.0\./i,
        ""
      );
  }
  return /Incompatible\s+With\s+Secondary\s+Licenses/i.test(normalized);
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

function readHeadUtf8(filePath, maxBytes = 4096) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeNoticeText(text) {
  return text.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim().toLowerCase();
}

function scanPackageLicenseAndNoticeFiles(
  pkgDir,
  depth = 0,
  state = { sourceHeaderCount: 0, truncated: false },
  options = { maxDepth: 6, maxSourceHeaders: 200 }
) {
  const licenseFiles = [];
  const noticeFiles = [];
  const readmeFiles = [];
  const sourceHeaderFiles = [];
  if (depth > options.maxDepth) {
    state.truncated = true;
    return { licenseFiles, noticeFiles, readmeFiles, sourceHeaderFiles, truncated: state.truncated };
  }
  const entries = fs.readdirSync(pkgDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") {
      continue;
    }
    const fullPath = path.join(pkgDir, entry.name);
    if (entry.isDirectory()) {
      const nested = scanPackageLicenseAndNoticeFiles(fullPath, depth + 1, state, options);
      licenseFiles.push(...nested.licenseFiles);
      noticeFiles.push(...nested.noticeFiles);
      readmeFiles.push(...nested.readmeFiles);
      sourceHeaderFiles.push(...nested.sourceHeaderFiles);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (/^(?:license|licence|copying)(?:[._-].*)?$/i.test(entry.name)) {
      licenseFiles.push(fullPath);
    } else if (/^notices?(?:[._-].*)?$/i.test(entry.name) || /thirdpartynotice/i.test(entry.name)) {
      noticeFiles.push(fullPath);
    } else if (/^readme(?:[._-].*)?$/i.test(entry.name)) {
      readmeFiles.push(fullPath);
    } else if (/\.(?:[cm]?js|[cm]?ts|d\.ts)$/i.test(entry.name)) {
      if (state.sourceHeaderCount < options.maxSourceHeaders) {
        state.sourceHeaderCount += 1;
        sourceHeaderFiles.push(fullPath);
      } else {
        state.truncated = true;
      }
    }
  }
  return { licenseFiles, noticeFiles, readmeFiles, sourceHeaderFiles, truncated: state.truncated };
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
  const preservedNoticeEntries = [];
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
      const relPath = path.relative(rootDir, noticePath).replace(/\\/g, "/");
      preservedNotices.push(relPath);
      preservedNoticeEntries.push({ relPath, content });
    } catch (err) {
      return {
        ok: false,
        error: `Unable to read Apache-2.0 NOTICE file "${noticeName}" in "${pkgName}": ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  return { ok: true, preservedNotices, preservedNoticeEntries };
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
    for (const [depName, depSpec] of Object.entries(deps)) {
      if (BANNED_PACKAGE_NAMES.has(depName)) {
        violations.push(`package.json ${section}: banned package "${depName}"`);
      }
      const aliasTarget = extractNpmAliasTarget(depSpec);
      if (aliasTarget && BANNED_PACKAGE_NAMES.has(aliasTarget)) {
        violations.push(`package.json ${section}: banned package alias "${depName}" -> "${aliasTarget}"`);
      }
    }
  }

  const hasAnyDeclaredDeps =
    Object.keys(rootPkg.dependencies ?? {}).length +
      Object.keys(rootPkg.devDependencies ?? {}).length +
      Object.keys(rootPkg.optionalDependencies ?? {}).length >
    0;

  const devPackagePaths = new Set();
  const expectedNonOptionalPaths = new Set();
  const runtimeApacheNoticePackages = new Set();
  const runtimeApacheNotices = [];
  const runtimeApacheNoticeEntries = [];
  const lockPath = path.join(rootDir, "package-lock.json");
  if (!fs.existsSync(lockPath)) {
    if (hasAnyDeclaredDeps) {
      violations.push("package-lock.json is missing while package.json declares dependencies");
    }
  } else {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (typeof lock.lockfileVersion !== "number" || lock.lockfileVersion < 2) {
      violations.push(`package-lock.json must use lockfileVersion >= 2 (got ${String(lock.lockfileVersion)})`);
    }
    const packages = lock.packages ?? {};
    for (const [pkgPath, meta] of Object.entries(packages)) {
      if (!pkgPath) {
        continue;
      }
      const normalizedPkgPath = pkgPath.replace(/\\/g, "/");
      if (meta && (meta.dev === true || meta.devOptional === true)) {
        devPackagePaths.add(normalizedPkgPath);
      }
      if (!(meta && (meta.optional === true || meta.devOptional === true))) {
        expectedNonOptionalPaths.add(normalizedPkgPath);
      }
      auditedLockPackages += 1;
      const pkgName = pkgPath.replace(/^.*node_modules\//, "");
      if (BANNED_PACKAGE_NAMES.has(pkgName)) {
        violations.push(`package-lock.json (${pkgPath}): banned package "${pkgName}"`);
      }
      if (meta && typeof meta.name === "string" && BANNED_PACKAGE_NAMES.has(meta.name)) {
        violations.push(`package-lock.json (${pkgPath}): banned package name "${meta.name}"`);
      }
      const check = isLicenseExpressionAllowed(meta.license);
      if (!check.allowed) {
        violations.push(`package-lock.json (${pkgPath}): ${check.reason}`);
      }
    }
    if (hasAnyDeclaredDeps && auditedLockPackages === 0) {
      violations.push("package-lock.json has no audited packages while package.json declares dependencies");
    }
  }

  const nodeModulesDir = path.join(rootDir, "node_modules");
  const installed = collectInstalledPackages(nodeModulesDir);
  const installedRelPaths = new Set();
  for (const item of installed) {
    const relPosixPath = path.relative(rootDir, item.dir).replace(/\\/g, "/");
    installedRelPaths.add(relPosixPath);
    auditedNodeModules += 1;
    const pkg = JSON.parse(fs.readFileSync(item.pkgJsonPath, "utf8"));
    const pkgName = typeof pkg.name === "string" ? pkg.name : path.relative(nodeModulesDir, item.dir);
    if (BANNED_PACKAGE_NAMES.has(pkgName)) {
      violations.push(`node_modules (${pkgName}): banned package "${pkgName}"`);
    }
    const check = isLicenseExpressionAllowed(pkg.license);
    if (!check.allowed) {
      violations.push(`node_modules (${pkgName}): ${check.reason}`);
    } else {
      if (/\bMPL-2\.0\b/.test(check.expr)) {
        const { licenseFiles, noticeFiles, readmeFiles, sourceHeaderFiles, truncated } =
          scanPackageLicenseAndNoticeFiles(
            item.dir,
            0,
            { sourceHeaderCount: 0, truncated: false },
            { maxDepth: Number.POSITIVE_INFINITY, maxSourceHeaders: Number.POSITIVE_INFINITY }
          );
        if (truncated) {
          violations.push(`node_modules (${pkgName}): MPL-2.0 Exhibit B scan truncated unexpectedly`);
        }
        for (const filePath of [...licenseFiles, ...noticeFiles, ...readmeFiles]) {
          try {
            const text = fs.readFileSync(filePath, "utf8");
            if (hasActiveMplExhibitB(text)) {
              violations.push(
                `node_modules (${pkgName}): MPL-2.0 Exhibit B ("Incompatible With Secondary Licenses") detected in ${path.relative(rootDir, filePath)}`
              );
            }
          } catch {
            // Ignore unreadable file if already non-regular
          }
        }
        for (const srcPath of sourceHeaderFiles) {
          try {
            const headerText = readHeadUtf8(srcPath, 4096);
            if (hasActiveMplExhibitB(headerText)) {
              violations.push(
                `node_modules (${pkgName}): MPL-2.0 Exhibit B ("Incompatible With Secondary Licenses") detected in header of ${path.relative(rootDir, srcPath)}`
              );
            }
          } catch {
            // Ignore unreadable file if already non-regular
          }
        }
      }
      if (/\bApache-2\.0\b/.test(check.expr)) {
        const noticeResult = checkApacheNoticePreservation(item.dir, pkgName, rootDir);
        if (!noticeResult.ok) {
          violations.push(noticeResult.error);
        } else if (noticeResult.preservedNotices.length > 0 && !devPackagePaths.has(relPosixPath)) {
          noticesToPreserve.push(...noticeResult.preservedNotices);
          runtimeApacheNotices.push(...noticeResult.preservedNotices);
          runtimeApacheNoticeEntries.push(...noticeResult.preservedNoticeEntries);
          runtimeApacheNoticePackages.add(pkgName.toLowerCase());
        }
      }
    }
  }

  for (const expectedPath of expectedNonOptionalPaths) {
    if (!installedRelPaths.has(expectedPath)) {
      violations.push(
        `node_modules missing non-optional lockfile package "${expectedPath}" (cannot verify on-disk license/NOTICE files)`
      );
    }
  }

  const hasRuntimeDeps = Object.keys(rootPkg.dependencies ?? {}).length > 0;
  if ((auditedLockPackages > 0 || hasRuntimeDeps) && auditedNodeModules === 0) {
    violations.push("node_modules directory is missing or empty while dependencies are declared");
  }

  if (runtimeApacheNotices.length > 0) {
    const rootNoticePath = path.join(rootDir, "NOTICE");
    const rootNoticeText = fs.existsSync(rootNoticePath) ? fs.readFileSync(rootNoticePath, "utf8") : "";
    const hasRootNotice = rootNoticeText.trim().length > 0;
    if (!hasRootNotice) {
      violations.push(
        `Root NOTICE file is required to preserve runtime Apache-2.0 NOTICE(s): ${runtimeApacheNotices.join(", ")}`
      );
    } else {
      const lowerNotice = rootNoticeText.toLowerCase();
      const normalizedRootNotice = normalizeNoticeText(rootNoticeText);
      for (const pkgName of runtimeApacheNoticePackages) {
        if (!lowerNotice.includes(pkgName)) {
          violations.push(
            `Root NOTICE file must reference runtime Apache-2.0 package attribution for "${pkgName}"`
          );
        }
      }
      for (const entry of runtimeApacheNoticeEntries) {
        const normalizedEntry = normalizeNoticeText(entry.content);
        if (normalizedEntry.length > 0 && !normalizedRootNotice.includes(normalizedEntry)) {
          violations.push(
            `Root NOTICE file must preserve full text from runtime Apache-2.0 NOTICE file "${entry.relPath}"`
          );
        }
      }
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
