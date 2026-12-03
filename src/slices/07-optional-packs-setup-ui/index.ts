export type {
  CreateSearchProviderOptions,
  CreateWebPackOptions,
  DomNodeLike,
  WebFetchInput,
  WebFetchOutput,
  WebPackConfig,
  WebSearchInput,
  WebSearchOutput
} from "./web-pack.ts";

export type {
  CreateGitHubPackOptions,
  CreateGitHubPortOptions,
  DbWriteTarget,
  GitHubAppConfig,
  GitHubBotAccountConfig,
  GitHubCreatePrInput,
  GitHubCreatePrOutput,
  GitHubMergePrInput,
  GitHubMergePrOutput,
  GitHubPackConfig,
  GitHubProposeExternalForkPrInput,
  GitHubProposeExternalForkPrOutput,
  GitHubReadThreadInput,
  GitHubReadThreadOutput,
  GitHubSearchReposInput,
  GitHubSearchReposOutput
} from "./github-pack.ts";

export type {
  CreateOpsDeployPackOptions,
  OpsLogsInput,
  OpsLogsOutput,
  OpsPromoteProdInput,
  OpsPromoteProdOutput,
  OpsRollbackProdInput,
  OpsRollbackProdOutput,
  OpsStageDeployInput,
  OpsStageDeployOutput,
  OpsStatusInput,
  OpsStatusOutput,
  PromoteOutboxRowInput,
  StageCandidateInput,
  StageCandidateResult,
  StagingSmokeInput,
  StagingSmokeOutput,
  VerifyReleaseInput,
  VerifyReleaseOutput
} from "./ops-deploy-pack.ts";

export type {
  CreateDashboardUiOptions,
  DashboardLocale,
  DashboardTelemetrySnapshot
} from "./dashboard-ui.ts";

/**
 * Lazy-loads the web search/fetch optional tool pack module on demand.
 */
export async function loadWebPackModule() {
  return import("./web-pack.ts");
}

/**
 * Lazy-loads the GitHub optional tool pack module on demand.
 */
export async function loadGitHubPackModule() {
  return import("./github-pack.ts");
}

/**
 * Lazy-loads the ops-deploy optional tool pack module on demand.
 */
export async function loadOpsDeployPackModule() {
  return import("./ops-deploy-pack.ts");
}

/**
 * Lazy-loads the companion Dashboard UI module on demand.
 */
export async function loadDashboardUiModule() {
  return import("./dashboard-ui.ts");
}
